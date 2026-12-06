"""Compact MCP interface to the shared Memty ledger."""
from __future__ import annotations

import difflib
import os

from ...context.privacy import LocalRoutingRequired, provider_allowed, provider_flags
from ...vault.paths import default_user_id, default_vault_path
from ...vault.ledger import (LOCAL_PROVIDERS, LockedSlot, MemtyLedger, TombstonedSlot,
                             _SENSITIVITY_RANK, _normalize_namespace)
from ...trust.receipts import log_blocked, log_served

try:  # module level so FastMCP can resolve the ``ctx: Context`` annotation
    from mcp.server.fastmcp import Context
except ImportError:  # pragma: no cover - create_server reports the missing dependency
    Context = None  # type: ignore[assignment,misc]

MAX_SYNC_SLOTS = 25
MAX_DRILL_CHARS = 4000
MAX_NAMESPACE_SUGGESTIONS = 3


def create_server(ledger: MemtyLedger):
    try:
        from mcp.server.fastmcp import FastMCP
    except ImportError as error:
        raise RuntimeError("MCP support requires: pip install memty") from error
    server = FastMCP("Memty", instructions=(
        "Call memty_sync with a namespace to recall memory; resources are not loaded automatically. "
        "If you do not know which namespace to use, call memty_namespaces first instead of guessing. "
        "Save or forget only on explicit user request. When you verify a durable project fact on "
        "your own (from code, config or the user), call memty_propose: new facts are saved as "
        "extracted, and changes to existing facts wait in the user's inbox for approval. Call "
        "memty_drill only when the user explicitly requests the archived source. Never claim a "
        "change succeeded unless confirmed."
    ))
    # MCP clients may forward results to a remote model; do not treat them as local.
    # Privacy decisions use this configured provider, never the client's self-reported name.
    provider = os.getenv("MEMTY_PROVIDER", "mcp")

    def client_name(ctx: Context | None) -> str | None:
        try:
            info = ctx.session.client_params.clientInfo  # type: ignore[union-attr]
            return str(info.name) or None
        except Exception:  # no ctx, outside a request, or a client that sent no clientInfo
            return None

    def kept_sensitivity(namespace: str, slot: str, requested: str) -> str:
        """An agent's write never lowers a slot's sensitivity (only the user's terminal can)."""
        requested = str(requested or "PUBLIC").upper()
        try:
            current = ledger.find(namespace, slot)
        except ValueError:
            return requested  # invalid names: record() reports the error
        if current and not current["tombstone"] and (
                _SENSITIVITY_RANK.get(current["sensitivity"], 0) > _SENSITIVITY_RANK.get(requested, 0)):
            return current["sensitivity"]
        return requested

    def namespace_index() -> dict[str, dict]:
        """Every namespace with live facts, counting only facts this provider may receive.

        A namespace whose facts are all hidden from the provider is still listed, with
        ``facts: 0`` and no ``updated_at``, so an agent reuses it instead of inventing a
        near-duplicate. Names, counts and times are returned; slots and values never are.
        """
        trusted = {str(item).casefold() for item in (getattr(ledger, "trusted_providers", None) or ())}
        provider_key, local, is_trusted = provider_flags(provider, trusted)
        index: dict[str, dict] = {}
        for fact in ledger.list():
            entry = index.setdefault(fact["namespace"], {"facts": 0, "updated_at": None})
            if fact["sensitivity"] == "SECRET" and not local:
                continue
            if not provider_allowed(fact, provider_key, is_trusted):
                continue
            entry["facts"] += 1
            updated = fact.get("updated_at")
            if updated is not None and (entry["updated_at"] is None or updated > entry["updated_at"]):
                entry["updated_at"] = updated
        return index

    def close_namespaces(namespace: str, known) -> list[str]:
        wanted = _normalize_namespace(namespace)
        parts = set(wanted.split("."))
        # Same last part or a shared part first ("memty" -> "repo.memty"), then fuzzy matches.
        related = [name for name in sorted(known)
                   if wanted and (name.rsplit(".", 1)[-1] == wanted.rsplit(".", 1)[-1]
                                  or parts & set(name.split(".")))]
        fuzzy = difflib.get_close_matches(wanted, sorted(known), n=MAX_NAMESPACE_SUGGESTIONS, cutoff=0.6)
        return list(dict.fromkeys(related + fuzzy))[:MAX_NAMESPACE_SUGGESTIONS]

    def capsule(namespace: str, query: str = "", client: str | None = None) -> dict:
        try:
            result = ledger.context(query, provider=provider, namespace=namespace,
                                    token_budget=120, strict_namespace=True)
        except LocalRoutingRequired as error:
            log_blocked(ledger, "mcp", provider, namespace=namespace, client=client)
            return {"error": "local_routing_required", **error.as_dict()}
        if result["text"]:
            log_served(ledger, "mcp", provider, result, namespace=namespace, client=client)
        reply = {"text": result["text"], "approx_tokens": result["approx_tokens"]}
        if not result["text"] and namespace:
            known = namespace_index()
            if _normalize_namespace(namespace) not in known:
                # An empty capsule from a misspelt namespace looks like "nothing saved"; say so.
                reply.update({
                    "error": "unknown_namespace", "namespace": namespace,
                    "suggestions": close_namespaces(namespace, known),
                    "message": (f"No memory is saved under namespace '{namespace}'. Call "
                                "memty_namespaces to see the namespaces that exist."),
                })
        return reply

    @server.resource("memty://capsule/{namespace}")
    def memty_capsule(namespace: str) -> str:
        """Read the provider-filtered, 120-token namespace capsule."""
        import json
        return json.dumps(capsule(namespace), ensure_ascii=False)

    @server.tool()
    def memty_namespaces() -> dict:
        """List the namespaces in the vault with a fact count and last update time each.

        Counts include only facts this server's provider may receive; no slots or values
        are returned. Use it to pick a namespace before calling memty_sync."""
        index = namespace_index()
        return {"namespaces": [{"namespace": name, **index[name]} for name in sorted(index)]}

    @server.tool()
    def memty_sync(namespace: str, action: str = "recall", query: str = "",
                   slot: str = "", value: str = "", sensitivity: str = "PUBLIC",
                   set_slots: dict[str, str] | None = None, ctx: Context | None = None) -> dict:
        """Recall a capsule; on explicit request save slots and return the updated capsule."""
        client = client_name(ctx)
        if set_slots is not None:
            if action != "recall" or slot or value:
                raise ValueError("set_slots cannot be combined with action, slot, or value")
            if (not isinstance(set_slots, dict) or not 1 <= len(set_slots) <= MAX_SYNC_SLOTS
                    or not all(isinstance(k, str) and isinstance(v, str) for k, v in set_slots.items())):
                raise ValueError("set_slots must contain 1 to 25 string slot/value pairs")
            saved, skipped = [], []
            for key, item in set_slots.items():
                try:
                    record = ledger.record(namespace, key, item, verification_state="USER_CONFIRMED",
                                           sensitivity=kept_sensitivity(namespace, key, sensitivity))
                    saved.append(record["slot"])
                except (LockedSlot, TombstonedSlot, ValueError) as error:
                    skipped.append({"slot": key, "reason": type(error).__name__})
            return {**capsule(namespace, query, client), "saved": saved, "skipped": skipped}
        if action == "recall":
            return capsule(namespace, query, client)
        if action == "remember":
            record = ledger.record(namespace, slot, value, verification_state="USER_CONFIRMED",
                                   sensitivity=kept_sensitivity(namespace, slot, sensitivity))
            return {"status": "saved", "namespace": record["namespace"], "slot": record["slot"]}
        if action == "forget":
            result = ledger.forget(namespace, slot, purge_raw=True)
            return {"status": "forgotten" if result else "not_found", "namespace": namespace, "slot": slot}
        raise ValueError("action must be recall, remember, or forget")

    @server.tool()
    def memty_propose(namespace: str, slot: str, value: str, reason: str = "",
                      sensitivity: str = "PUBLIC", ctx: Context | None = None) -> dict:
        """Propose a fact you learned. New slots are saved as extracted; a change to an
        existing or user-deleted slot is queued for the user's approval (memty inbox)."""
        result = ledger.propose(namespace, slot, value, sensitivity=sensitivity, reason=reason,
                                proposed_by=client_name(ctx) or provider)
        if result["status"] == "pending_review":
            result["message"] = ("Queued for the user's review; the saved value is unchanged "
                                 "until they run memty approve.")
        return result

    @server.tool()
    def memty_drill(namespace: str, slot: str) -> dict:
        """Read archived source for one slot, only for an explicitly requested local model."""
        if provider.casefold() not in LOCAL_PROVIDERS:
            return {"error": "local_only", "message": "Archived source is available only to a local model."}
        fact = ledger.find(namespace, slot)
        if not fact or fact["tombstone"]:
            return {"error": "not_found"}
        raw = ledger.drill_down(fact_id=fact["id"])
        if raw is None:
            return {"error": "no_archived_source"}
        content = raw["raw_content"]
        return {"namespace": namespace, "slot": slot,
                "source": content[:MAX_DRILL_CHARS], "truncated": len(content) > MAX_DRILL_CHARS}

    return server


def main() -> None:
    from ...runtime.daemon import DaemonLedger
    ledger = DaemonLedger(default_vault_path(), default_user_id())
    try:
        create_server(ledger).run(transport="stdio")
    finally:
        ledger.close()


if __name__ == "__main__":
    main()
