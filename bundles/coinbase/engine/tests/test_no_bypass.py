"""tests/test_no_bypass.py: the AST guard on the exchange's write surface.

`Exchange` exposes six methods that move money on the real account:
`place_limit`, `place_equity_limit`, `cancel`, `deposit`, `limit_order_gtc` and
`cancel_orders`.  Three files may reach them: `gateway.py` (the single gate
every intent passes, the only place an order is placed or cancelled),
`exchange.py` (the adapters that implement them) and `router.py` (which forwards
a call to the adapter that owns the product).  Every other module in the package
has to go through the gateway or the router, so a stray `ex.place_limit(...)` in
an api, reconcile or runner module is a bypass and this scan reports it.

The scan is static: `scan_source(relative_path, source)` parses the text with
`ast` and returns finding strings, and it imports nothing from the package (it
has to run on source that may not import).  Rules are keyed by the file's path
relative to `src/crow_coinbase` (`gateway.py`, `strategies/gateway.py`), never
by its basename: a submodule that happens to be called `gateway.py` is not the
gateway, and one called `exchange.py` is not the adapter.

* `WRITE_NAMES` as an `ast.Attribute` (`ex.cancel(...)`) or as a bare
  `ast.Name` (`place_limit(...)`) is a finding unless the whole relative path is
  `gateway.py`/`exchange.py`/`router.py`; in `watchdog.py` only `cancel` is
  allowed, because the watchdog takes orders off the book and never puts them
  on.
* A string constant (`getattr(ex, "place_limit")`, `{"place_limit": ...}`) is a
  finding on those same terms for every write name but `cancel`.  Outside the
  three write files, `place_limit`, `place_equity_limit`, `deposit`,
  `limit_order_gtc` and `cancel_orders` are write names wherever they are
  spelled as a string, with no exemptions.
* The string `cancel` is different: it is ordinary vocabulary as well as a
  method name — an intent's action, a watchdog policy — so the bare string is a
  finding only where it would dispatch the method.  That is a positional
  argument of `getattr`, `setattr`, `hasattr`, `delattr`, `methodcaller` or
  `__getattribute__`, the ways of reaching a method by name.  A comparison, a
  keyword value, a tuple member, a `Literal[...]` element or a dict value is
  not a finding.  `watchdog.py` may cancel, but only spelled out: the next rule
  refuses the lookup spelling outright there.
* In `watchdog.py` alone, any call whose callee ends in `getattr` or
  `methodcaller` is a finding (`WATCHDOG_LOOKUP`), whatever its arguments: a
  name built somewhere else and resolved at runtime is exactly how the one
  method this file may call would be reached without ever spelling `cancel`.
  The same lookup in another file, with an argument that is neither `self` nor a
  write name, stays quiet.
* The gateway's own send/adopt/reprice steps — `_send`, `_submit_place`,
  `_adopt`, `_evaluate_place` — write an order row and call the exchange by
  design, so as an attribute (`gw._send(...)`) or as a bare name (`_send(...)`)
  each is a finding in every file but `gateway.py`.
* `client` as an attribute (`ex.client.get_accounts()`, `self.client`) is the
  SDK client's own name, so it is a finding outside `exchange.py`.
* Every SDK order method is off limits in every file, the write files included:
  an attribute or a bare name starting with `create_order`, `market_order`,
  `limit_order`, `stop_limit`, `trigger_bracket`, `edit_order`,
  `close_position` or `preview_` is a finding.  There are two exemptions, each
  bound to a lexical location inside `exchange.py`: the exact name
  `limit_order_gtc` (the crypto write path) and `create_order`, which may only
  be called from inside `class LiveExchange` > `def place_equity_limit`.  A
  method of that name on any other class, or the same call made from
  `place_limit`, is a finding, so the equity request cannot be smuggled into the
  crypto path or into a helper beside it.  Only attributes and names are
  scanned, so `exchange.py`'s `"preview_failure_reason"` string constant — a
  string, not a call — stays quiet.
* Universal, in every file including the two write files: `getattr`/`setattr`/
  `delattr`/`vars` whose first argument is the name `self`, any `__dict__`
  attribute access, a call to `eval`/`exec`/`__import__`, and an `importlib`
  import.  These are how a write name could be reached without ever spelling it
  as an attribute, so they are refused even inside the gateway.
* Outside `exchange.py`: any `coinbase...` import (aliasing included) and any
  `RESTClient` name, attribute or import.  The SDK client lives in the adapter
  and nowhere else.

Nothing needs a per-file exemption from the string-constant rule: `cancel` is
allowed as vocabulary by the rule itself, so `limits.py` naming the watchdog
policy in `WATCHDOG_POLICIES` and `strategies/base.py` spelling the intent
action in a `Literal[...]` annotation both pass unremarked, as does a runner
comparing `intent.action == "cancel"` or a grid building
`OrderIntent(action="cancel", ...)`.

The real-tree test walks `src/crow_coinbase/**/*.py`, scans each file under its
path relative to the package root, and asserts every file comes back with no
findings, and that `gateway.py`, `exchange.py` and `router.py` are among the
relative paths scanned (so an empty or mis-rooted glob cannot pass).  The
parametrized tests feed `scan_source` snippets: each bypass snippet has to
produce at least one finding, and the allowed snippets have to produce none.
"""

from __future__ import annotations

import ast
import sys
import textwrap
from pathlib import Path

import pytest

WRITE_NAMES = frozenset(
    {
        "place_limit",
        "place_equity_limit",
        "cancel",
        "deposit",
        "limit_order_gtc",
        "cancel_orders",
    }
)
# The only files that may reach the write surface, by path from the package root.
WRITE_ALLOWED_FILES = frozenset({"gateway.py", "exchange.py", "router.py"})
# The watchdog may take orders off the book, never put them on.
WATCHDOG_FILE = "watchdog.py"
WATCHDOG_WRITE_NAMES = frozenset({"cancel"})
# The only file that may import the Coinbase SDK — and the only one that may
# name the SDK client, or call one of its order methods.
COINBASE_ALLOWED_FILES = frozenset({"exchange.py"})
# The gateway's private execution steps: they write the order row and reach the
# exchange, so only the gateway itself may name them.
GATEWAY_FILE = "gateway.py"
GATEWAY_PRIVATE_NAMES = frozenset(
    {"_send", "_submit_place", "_adopt", "_evaluate_place"}
)
# The SDK's other order entry points.  The one the adapter needs for crypto,
# `limit_order_gtc`, is exempted by name inside exchange.py alone.
SDK_ORDER_PREFIXES = (
    "create_order",
    "market_order",
    "limit_order",
    "stop_limit",
    "trigger_bracket",
    "edit_order",
    "close_position",
    "preview_",
)
SDK_ALLOWED_ORDER_NAME = "limit_order_gtc"
# `create_order` is the equity path's one SDK call: allowed in exchange.py only,
# and only lexically inside this method of this class.
SDK_EQUITY_ORDER_NAME = "create_order"
SDK_EQUITY_ORDER_SITE = ("place_equity_limit", "LiveExchange")
# Builtins that read or rebind attributes by name.
SELF_INSPECTION_BUILTINS = frozenset({"getattr", "setattr", "delattr", "vars"})
# Builtins that build code or imports at runtime.
CODE_EXECUTION_BUILTINS = frozenset({"eval", "exec", "__import__"})
# In the watchdog a method reached by a name built elsewhere is refused whatever
# that name turns out to be: the file has one method to call, spelled out.
WATCHDOG_LOOKUP_CALLEES = frozenset({"getattr", "methodcaller"})
# The write names whose string spelling is a finding on its own; `cancel` is
# vocabulary as well, so its string only counts at a by-name lookup.
WRITE_NAME_LITERALS = WRITE_NAMES - {"cancel"}
# Ways of reaching a method by its name.
NAME_LOOKUP_CALLEES = frozenset(
    {
        "getattr",
        "setattr",
        "hasattr",
        "delattr",
        "methodcaller",
        "__getattribute__",
    }
)

SRC = Path(__file__).resolve().parents[1] / "src" / "crow_coinbase"


# ---------------------------------------------------------------- scan helpers


def _dotted(node: ast.AST) -> str:
    """The dotted spelling of a Name/Attribute chain (`builtins.eval`), else ""."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = _dotted(node.value)
        return f"{base}.{node.attr}" if base else node.attr
    return ""


def _last_part(dotted: str) -> str:
    """The final segment of a dotted name (`a.b.eval` -> `eval`)."""
    return dotted.rsplit(".", 1)[-1]


def _is_coinbase_module(module: str) -> bool:
    return module == "coinbase" or module.startswith("coinbase.")


def _is_importlib_module(module: str) -> bool:
    return module == "importlib" or module.startswith("importlib.")


def _is_sdk_order_name(
    name: str, relative: str, enclosing: tuple[str, ...] = ()
) -> bool:
    """True when *name* is an SDK order method this package must not reach.

    Every SDK order entry point is refused in every file.  Two exemptions, each
    only inside `exchange.py`: `limit_order_gtc`, the crypto write path, and
    `create_order`, which is the equity path's call and may only appear lexically
    inside `LiveExchange.place_equity_limit`.  *enclosing* is the node's
    surroundings, innermost first, as `_enclosing_names` reports them.
    """
    if relative in COINBASE_ALLOWED_FILES:
        if name == SDK_ALLOWED_ORDER_NAME:
            return False
        site = enclosing[: len(SDK_EQUITY_ORDER_SITE)]
        if name == SDK_EQUITY_ORDER_NAME and site == SDK_EQUITY_ORDER_SITE:
            return False
    return name.startswith(SDK_ORDER_PREFIXES)


def _enclosing_names(tree: ast.AST) -> dict[int, tuple[str, ...]]:
    """Node id -> the function and class names it sits inside, innermost first.

    A call written in `LiveExchange.place_equity_limit` maps to
    `("place_equity_limit", "LiveExchange")`; the same call in a module-level
    helper maps to `("helper",)`.  That is what lets the equity exemption be a
    location rather than a method name.
    """
    out: dict[int, tuple[str, ...]] = {}
    stack: list[str] = []

    def walk(node: ast.AST) -> None:
        out[id(node)] = tuple(reversed(stack))
        push = isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        if push:
            stack.append(node.name)
        for child in ast.iter_child_nodes(node):
            walk(child)
        if push:
            stack.pop()

    walk(tree)
    return out


def _lookup_arguments(tree: ast.AST) -> set[int]:
    """Ids of the constants handed straight to a by-name lookup.

    `getattr(ex, "cancel")` and `methodcaller("cancel", ...)` reach the method
    by spelling its name, so that one use of the string is a bypass; the same
    string in a comparison or an annotation dispatch nothing.
    """
    found: set[int] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        if _last_part(_dotted(node.func)) not in NAME_LOOKUP_CALLEES:
            continue
        for arg in node.args:
            if isinstance(arg, ast.Constant):
                found.add(id(arg))
    return found


def scan_source(filename: str, source: str) -> list[str]:
    """Return one finding string per rule violation in *source*.

    *filename* is the file's path relative to the package root — `gateway.py`,
    `strategies/gateway.py` — and the allow rules compare that whole path, so a
    snippet can be scanned under a path that only exists in this test file and a
    same-named submodule never inherits an exemption.
    """
    relative = Path(filename).as_posix()
    tree = ast.parse(source, filename=relative)
    lookup_arguments = _lookup_arguments(tree)
    enclosing = _enclosing_names(tree)
    findings: list[str] = []

    def add(node: ast.AST, code: str, detail: str) -> None:
        findings.append(f"{relative}:{getattr(node, 'lineno', 0)}: {code}: {detail}")

    def write_allowed(attr: str) -> bool:
        if relative in WRITE_ALLOWED_FILES:
            return True
        return relative == WATCHDOG_FILE and attr in WATCHDOG_WRITE_NAMES

    sdk_files = str(sorted(COINBASE_ALLOWED_FILES))
    sdk_detail = "RESTClient outside " + sdk_files
    client_detail = "SDK client outside " + sdk_files

    for node in ast.walk(tree):
        site = enclosing.get(id(node), ())
        if isinstance(node, ast.Attribute):
            if node.attr in WRITE_NAMES and not write_allowed(node.attr):
                add(node, "WRITE_ACCESS", f"{node.attr} reached from {relative}")
            if node.attr in GATEWAY_PRIVATE_NAMES and relative != GATEWAY_FILE:
                add(node, "PRIVATE_STEP", f"{node.attr} reached from {relative}")
            if node.attr == "client" and relative not in COINBASE_ALLOWED_FILES:
                add(node, "SDK_CLIENT", client_detail)
            if _is_sdk_order_name(node.attr, relative, site):
                add(node, "SDK_ORDER", f"SDK order method {node.attr} in {relative}")
            if node.attr == "__dict__":
                add(node, "DICT_ACCESS", "__dict__ attribute access")
            if node.attr == "RESTClient" and relative not in COINBASE_ALLOWED_FILES:
                add(node, "REST_CLIENT", sdk_detail)

        elif isinstance(node, ast.Name):
            if node.id in WRITE_NAMES and not write_allowed(node.id):
                add(node, "WRITE_NAME", f"{node.id} used as a bare name in {relative}")
            if node.id in GATEWAY_PRIVATE_NAMES and relative != GATEWAY_FILE:
                add(
                    node,
                    "PRIVATE_STEP",
                    f"{node.id} used as a bare name in {relative}",
                )
            if _is_sdk_order_name(node.id, relative, site):
                add(node, "SDK_ORDER", f"SDK order name {node.id} in {relative}")
            if node.id == "RESTClient" and relative not in COINBASE_ALLOWED_FILES:
                add(node, "REST_CLIENT", sdk_detail)

        elif isinstance(node, ast.Constant):
            if not isinstance(node.value, str) or node.value not in WRITE_NAMES:
                continue
            if write_allowed(node.value):
                continue
            # `cancel` is vocabulary too: only a by-name lookup reaches the
            # method with it.
            if (
                node.value not in WRITE_NAME_LITERALS
                and id(node) not in lookup_arguments
            ):
                continue
            add(
                node,
                "WRITE_NAME",
                f"string {node.value!r} names a write method in {relative}",
            )

        elif isinstance(node, ast.Call):
            callee = _last_part(_dotted(node.func))
            if relative == WATCHDOG_FILE and callee in WATCHDOG_LOOKUP_CALLEES:
                add(
                    node,
                    "WATCHDOG_LOOKUP",
                    f"{callee}(...) by name in {relative}",
                )
            if callee in SELF_INSPECTION_BUILTINS and node.args:
                first = node.args[0]
                if isinstance(first, ast.Name) and first.id == "self":
                    add(node, "SELF_INSPECTION", f"{callee}(self, ...)")
            if callee in CODE_EXECUTION_BUILTINS:
                add(node, "CODE_EXECUTION", f"call to {callee}")

        elif isinstance(node, ast.Import):
            for alias in node.names:
                if _is_importlib_module(alias.name):
                    add(node, "IMPORTLIB", f"import {alias.name}")
                if (
                    _is_coinbase_module(alias.name)
                    and relative not in COINBASE_ALLOWED_FILES
                ):
                    add(node, "COINBASE_IMPORT", f"import {alias.name} in {relative}")

        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if _is_importlib_module(module):
                add(node, "IMPORTLIB", f"from {module} import ...")
            if _is_coinbase_module(module) and relative not in COINBASE_ALLOWED_FILES:
                add(node, "COINBASE_IMPORT", f"from {module} import ... in {relative}")

    return findings


# ---------------------------------------------------------------- the real tree


def _package_files() -> list[Path]:
    return sorted(path for path in SRC.rglob("*.py") if path.is_file())


def test_real_tree_has_no_write_bypass():
    """The whole package comes back clean, and the two write files are in the walk."""
    files = _package_files()
    assert files, f"no python files found under {SRC}"

    scanned: set[str] = set()
    findings: list[str] = []
    for path in files:
        relative = path.relative_to(SRC).as_posix()
        scanned.add(relative)
        findings.extend(scan_source(relative, path.read_text(encoding="utf-8")))

    # An empty or mis-rooted glob would make the findings assertion vacuous.
    assert "gateway.py" in scanned, f"gateway.py not scanned; saw {sorted(scanned)}"
    assert "exchange.py" in scanned, f"exchange.py not scanned; saw {sorted(scanned)}"
    assert "router.py" in scanned, f"router.py not scanned; saw {sorted(scanned)}"
    assert "books.py" in scanned, f"books.py not scanned; saw {sorted(scanned)}"

    assert findings == [], "\n".join(findings)


# ---------------------------------------------------------------- snippets


def _module(text: str) -> str:
    """A snippet as module source (the literals below are written indented)."""
    return textwrap.dedent(text).strip("\n") + "\n"


NEGATIVE_CASES = [
    pytest.param(
        "api.py",
        _module(
            """
            def place(ex, cid, product, side, size, price):
                return ex.place_limit(cid, product, side, size, price)
            """
        ),
        id="direct-place_limit-call-in-api",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            def cancel_hook(ex):
                f = ex.cancel_orders
                return f
            """
        ),
        id="bound-write-method-in-runner",
    ),
    pytest.param(
        "reconcile.py",
        _module(
            """
            def seed(ex, quote, base):
                ex.deposit("USDC", quote, "seed")
            """
        ),
        id="deposit-in-reconcile",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def place(ex, cid):
                return getattr(ex, "place_limit")(cid)
            """
        ),
        id="getattr-string-place_limit",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def lookup(self, name):
                return getattr(self, name)
            """
        ),
        id="getattr-self-in-gateway",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            def snapshot(self):
                return vars(self)
            """
        ),
        id="vars-self-in-exchange",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            def fields(self):
                return self.__dict__
            """
        ),
        id="dunder-dict-in-exchange",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            from coinbase.rest import RESTClient as C
            """
        ),
        id="aliased-coinbase-import-in-api",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            import coinbase

            client = coinbase.rest.RESTClient(api_key=None, api_secret=None)
            """
        ),
        id="dotless-coinbase-import-in-runner",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def evaluate():
                return eval("1")
            """
        ),
        id="eval-in-api",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            import importlib

            rest = importlib.import_module("coinbase.rest")
            """
        ),
        id="importlib-in-api",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            rest = __import__("coinbase.rest")
            """
        ),
        id="dunder-import-in-runner",
    ),
    pytest.param(
        "watchdog.py",
        _module(
            """
            def stop(ex, cid, product, side, size, price):
                return ex.place_limit(cid, product, side, size, price)
            """
        ),
        id="watchdog-place_limit",
    ),
    pytest.param(
        "watchdog.py",
        _module(
            """
            def stop(ex, ids):
                return ex.cancel_orders(ids)
            """
        ),
        id="watchdog-cancel_orders",
    ),
    pytest.param(
        "reconcile.py",
        _module(
            """
            HANDLERS = {"cancel": "on_cancel", "place_limit": "on_place"}
            """
        ),
        id="string-name-table-in-reconcile",
    ),
    pytest.param(
        "limits.py",
        _module(
            """
            DEFAULT_WRITE = "place_limit"
            """
        ),
        id="string-place_limit-in-limits",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def cancel_one(ex, ids):
                return getattr(ex, "cancel")(ids)
            """
        ),
        id="getattr-string-cancel-in-api",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            import operator


            def method(ex, ids):
                return operator.methodcaller("cancel", ids)(ex)
            """
        ),
        id="methodcaller-string-cancel-in-runner",
    ),
    pytest.param(
        "worker.py",
        _module(
            """
            def arm(self, size):
                setattr(self, "size", size)
            """
        ),
        id="setattr-self-in-worker",
    ),
    # ---- the watchdog may not reach a method by a name built elsewhere
    pytest.param(
        "watchdog.py",
        _module(
            """
            def sweep(ex, name, ids):
                return getattr(ex, name)(ids)
            """
        ),
        id="watchdog-getattr-by-name",
    ),
    pytest.param(
        "watchdog.py",
        _module(
            """
            import operator


            def sweep(ex, name, ids):
                return operator.methodcaller(name, ids)(ex)
            """
        ),
        id="watchdog-methodcaller-by-name",
    ),
    pytest.param(
        "books.py",
        _module(
            """
            def place(ex, cid, product, side, size, price):
                return ex.place_limit(cid, product, side, size, price)
            """
        ),
        id="place_limit-in-books",
    ),
    # ---- the allow rules are keyed on the whole relative path, not the basename
    pytest.param(
        "strategies/gateway.py",
        _module(
            """
            def send(self, cid, product, side, size, price):
                return self.exchange.place_limit(cid, product, side, size, price)
            """
        ),
        id="submodule-named-gateway-is-not-the-gateway",
    ),
    pytest.param(
        "strategies/exchange.py",
        _module(
            """
            from coinbase.rest import RESTClient
            """
        ),
        id="submodule-named-exchange-is-not-the-adapter",
    ),
    # ---- the gateway's private execution steps
    pytest.param(
        "api.py",
        _module(
            """
            def resend(gw, cid, product, side, size, price):
                return gw._send(cid, product, side, size, price)
            """
        ),
        id="private-send-in-api",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            def evaluate(gw, source, owner, intent, product):
                return gw._evaluate_place(source, owner, intent, product)
            """
        ),
        id="private-evaluate_place-in-runner",
    ),
    pytest.param(
        "reconcile.py",
        _module(
            """
            def handler(gw):
                return gw._adopt
            """
        ),
        id="private-adopt-in-reconcile",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def place(gw, source, owner, intent, product):
                return gw._submit_place(source, owner, intent, product)
            """
        ),
        id="private-submit_place-in-api",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            def route(handler):
                return _send(handler)
            """
        ),
        id="bare-private-step-name-in-runner",
    ),
    # ---- the SDK client and the SDK's other order methods
    pytest.param(
        "api.py",
        _module(
            """
            def accounts(ex):
                return ex.client.get_accounts()
            """
        ),
        id="sdk-client-in-api",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            class LiveExchange:
                def market_buy(self, cid, product, size):
                    return self.client.market_order_buy(
                        client_order_id=cid, product_id=product, base_size=size
                    ).to_dict()
            """
        ),
        id="sdk-market-order-in-exchange",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            def place(client, cid):
                return client.create_order(client_order_id=cid)
            """
        ),
        id="sdk-create_order-in-exchange",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            def amend(x, order_id):
                return x.edit_order(order_id=order_id)
            """
        ),
        id="sdk-edit_order-in-runner",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def preview(x, cid, product, side, size, price):
                return x.preview_order(cid, product, side, size, price)
            """
        ),
        id="sdk-preview-order-in-gateway",
    ),
    pytest.param(
        "strategies/exchange.py",
        _module(
            """
            def place(x, cid, product, side, size, price):
                return x.limit_order_gtc(cid, product, side, size, price)
            """
        ),
        id="sdk-limit_order_gtc-outside-exchange",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            def flatten(ex, product):
                return ex.close_position(product_id=product, size="1")
            """
        ),
        id="sdk-close_position-in-runner",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            class LiveExchange:
                def flatten(self, product):
                    return self.client.close_position(product_id=product).to_dict()
            """
        ),
        id="sdk-close_position-in-exchange",
    ),
    # ---- the equity write surface: a write name of its own, one allowed file set
    pytest.param(
        "runner.py",
        _module(
            """
            def place_equity(ex, cid, product, side, size, price):
                return ex.place_equity_limit(cid, product, side, size, price)
            """
        ),
        id="place_equity_limit-in-runner",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def place_equity(ex, cid, product, side, size, price):
                return ex.place_equity_limit(cid, product, side, size, price)
            """
        ),
        id="place_equity_limit-in-api",
    ),
    pytest.param(
        "watchdog.py",
        _module(
            """
            def place_equity(ex, cid, product, side, size, price):
                return ex.place_equity_limit(cid, product, side, size, price)
            """
        ),
        id="place_equity_limit-in-watchdog",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def place_equity(ex, cid):
                return getattr(ex, "place_equity_limit")(cid)
            """
        ),
        id="getattr-string-place_equity_limit-in-api",
    ),
    # ---- create_order: allowed only inside LiveExchange.place_equity_limit
    pytest.param(
        "exchange.py",
        _module(
            """
            class LiveExchange:
                def place_limit(self, cid, product, side, size, price):
                    return self.client.create_order(
                        client_order_id=cid, product_id=product, side=side
                    ).to_dict()
            """
        ),
        id="sdk-create_order-in-the-crypto-path",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            class Other:
                def place_equity_limit(self, cid, product, side, size, price):
                    return self.client.create_order(
                        client_order_id=cid, product_id=product, side=side
                    ).to_dict()
            """
        ),
        id="sdk-create_order-from-a-same-named-method-elsewhere",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def place(x, cid):
                return x.create_order(client_order_id=cid)
            """
        ),
        id="sdk-create_order-in-gateway",
    ),
    pytest.param(
        "router.py",
        _module(
            """
            def place(x, cid):
                return x.create_order(client_order_id=cid)
            """
        ),
        id="sdk-create_order-in-router",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            def place(x, cid):
                return x.create_order(client_order_id=cid)
            """
        ),
        id="sdk-create_order-in-runner",
    ),
    pytest.param(
        "router.py",
        _module(
            """
            class ExchangeRouter:
                def accounts(self):
                    return self.crypto.client.get_accounts().to_dict()
            """
        ),
        id="sdk-client-in-router",
    ),
    pytest.param(
        "router.py",
        _module(
            """
            from coinbase.rest import RESTClient
            """
        ),
        id="coinbase-import-in-router",
    ),
]


ALLOWED_CASES = [
    pytest.param(
        "watchdog.py",
        _module(
            """
            def stop(ex, ids):
                return ex.cancel(ids)
            """
        ),
        id="watchdog-cancel-only",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def send(self, cid, product, side, size, price):
                return self.exchange.place_limit(cid, product, side, size, price)
            """
        ),
        id="gateway-place_limit",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def route(intent):
                if intent.action == "cancel":
                    return "cancel"
                return "place"
            """
        ),
        id="gateway-cancel-vocabulary",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def resend(self, cid, product, side, size, price):
                return self._send(cid, product, side, size, price)

            def evaluate(self, source, owner, intent, product):
                return self._evaluate_place(source, owner, intent, product)
            """
        ),
        id="gateway-private-steps",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            class LiveExchange:
                def __init__(self, creds):
                    from coinbase.rest import RESTClient

                    self.client = RESTClient(timeout=15, **creds)

                def place_limit(self, cid, product, side, size, price):
                    return self.client.limit_order_gtc(
                        client_order_id=cid,
                        product_id=product,
                        side=side,
                        base_size=format(size, "f"),
                        limit_price=format(price, "f"),
                        post_only=True,
                    ).to_dict()

                def cancel(self, order_ids):
                    return self.client.cancel_orders(order_ids=order_ids).to_dict()
            """
        ),
        id="exchange-sdk-and-write-methods",
    ),
    pytest.param(
        "exchange.py",
        _module(
            """
            class Balances:
                def __init__(self, client):
                    self.client = client

                def accounts(self):
                    return self.client.get_accounts(limit=250).to_dict()
            """
        ),
        id="exchange-sdk-client-read",
    ),
    pytest.param(
        "limits.py",
        _module(
            """
            DEFAULT_WATCHDOG_POLICY = "leave"
            WATCHDOG_POLICIES = ("leave", "cancel")
            """
        ),
        id="limits-watchdog-policies",
    ),
    pytest.param(
        "base.py",
        _module(
            """
            from typing import Literal

            def intent(action: Literal["place", "cancel"]) -> str:
                return action
            """
        ),
        id="intent-action-annotation",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def route(intent):
                if intent.action == "cancel":
                    return "cancelled"
                return "placed"
            """
        ),
        id="api-cancel-action-comparison",
    ),
    pytest.param(
        "grid.py",
        _module(
            """
            from crow_coinbase.strategies.base import OrderIntent


            def cancel_rung(cid):
                return OrderIntent(action="cancel", cancel_cid=cid)
            """
        ),
        id="grid-order-intent-cancel",
    ),
    pytest.param(
        "runner.py",
        _module(
            """
            from typing import Literal


            def intent(action: Literal["place", "cancel"]) -> str:
                return action
            """
        ),
        id="runner-intent-action-annotation",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            def fetch(ex, name):
                return getattr(ex, name)()
            """
        ),
        id="getattr-by-variable-outside-watchdog",
    ),
    pytest.param(
        "api.py",
        _module(
            """
            from decimal import Decimal

            from crow_coinbase.money import ProductSpec


            def price_for(spec: ProductSpec, bid: Decimal, ask: Decimal) -> Decimal:
                spread = ask - bid
                return bid + spread / 2
            """
        ),
        id="clean-api-module",
    ),
    # ---- the equity write path: one SDK call, in one place
    pytest.param(
        "exchange.py",
        _module(
            """
            class LiveExchange:
                def place_equity_limit(self, cid, product, side, size, price):
                    return self.client.create_order(
                        client_order_id=cid,
                        product_id=product,
                        side=side,
                        order_configuration={
                            "limit_limit_gtc": {
                                "base_size": format(size, "f"),
                                "limit_price": format(price, "f"),
                            }
                        },
                        equity_order_metadata={
                            "equity_trading_session": "EQUITY_TRADING_SESSION_NORMAL",
                            "displayed_order_config": "LIMIT_GFD",
                        },
                    ).to_dict()
            """
        ),
        id="exchange-equity-create_order",
    ),
    pytest.param(
        "gateway.py",
        _module(
            """
            def place_equity(self, cid, product, side, size, price):
                return self.exchange.place_equity_limit(cid, product, side, size, price)
            """
        ),
        id="gateway-place_equity_limit",
    ),
    pytest.param(
        "router.py",
        _module(
            """
            class ExchangeRouter:
                def place_limit(self, cid, product, side, size, price):
                    return self.crypto.place_limit(cid, product, side, size, price)

                def place_equity_limit(self, cid, product, side, size, price):
                    return self.equity.place_equity_limit(cid, product, side, size, price)

                def cancel(self, ids):
                    return self.crypto.cancel(ids)

                def seed(self, currency, amount):
                    return self.crypto.deposit(currency, amount, "seed")
            """
        ),
        id="router-forwards-the-write-surface",
    ),
]


@pytest.mark.parametrize("filename,source", NEGATIVE_CASES)
def test_scan_flags_a_bypass(filename: str, source: str) -> None:
    findings = scan_source(filename, source)
    assert findings, f"{filename}: no finding for\n{source}"


@pytest.mark.parametrize("filename,source", ALLOWED_CASES)
def test_scan_allows_the_gateway_paths(filename: str, source: str) -> None:
    findings = scan_source(filename, source)
    assert findings == [], "\n".join(findings)


# ---------------------------------------------------------------- the lab's offline surface
#
# Nothing under `lab/` may name an order-placement surface: the research lab
# only describes a desired trade and fills it arithmetically.  This scan is
# static and scoped by path, so a file counts as lab code only when its path
# from the package root starts with "lab/".
#
# The surface it refuses is every way of reaching an order:
#
# * the gateway's own name and the write methods the package spells out:
#   `OrderGateway`, `create_order`, `deposit`, `limit_order_gtc`.
# * any name carrying one of the prefixes `place_`, `cancel`, `create_order`,
#   `edit_`, `market_order`, `limit_order` or `preview_order`.  That covers the
#   SDK's order entry points along with the adapter's write methods:
#   `place_limit`, `cancel_orders`, `create_order`, `edit_order`,
#   `market_order_buy`, `limit_order_gtd`, `preview_order`.
# * an import of the exchange adapter, absolute or relative, and the `exchange`
#   name pulled out of the package it lives in: `import crow_coinbase.exchange`,
#   `from crow_coinbase.exchange import Exchange`, `from ..exchange import
#   Exchange`, `from crow_coinbase import exchange`, `from .. import exchange`.
#   An adapter in hand is the live account in hand, whatever the lab means to do
#   with it.
#
# The adapter is not the only module that carries the live account, so imports
# are also an allowlist: the standard library and the lab package, nothing else.
# `credentials` opens the API key, `router` forwards a write to the adapter,
# `gateway` places the order, and a name reached without an import (through
# `vars`, a `globals()` subscript, `getattr` with a computed name, `importlib`)
# is the same reach spelled differently.

LAB_FORBIDDEN_NAMES = frozenset(
    {
        "OrderGateway",
        "create_order",
        "deposit",
        "limit_order_gtc",
        "preview_order",
    }
)
LAB_FORBIDDEN_PREFIXES = (
    "place_",
    "cancel",
    "create_order",
    "edit_",
    "market_order",
    "limit_order",
    "preview_order",
)


# The import allowlist: the lab package and the standard library.  `urllib` is
# standard library as well, but only the one module that fetches candles may
# import it.
LAB_PACKAGE = "crow_coinbase.lab"
LAB_URLLIB_FILES = frozenset({"lab/feeds.py"})
LAB_THREADING_FILES = frozenset({"lab/store.py"})

# Ways of reaching a name without spelling it out.
LAB_DYNAMIC_CALLS = frozenset({"vars", "__import__", "eval", "exec", "compile"})
LAB_NAMED_LOOKUPS = frozenset({"getattr", "setattr"})
LAB_SCOPE_CALLS = frozenset({"globals", "locals"})

# Standard-library modules that are a way out of the sandbox the allowlist
# draws: running or resolving code by name, the loaded-module table, the
# builtins, deserialisers that run code, native code, processes, sockets and the
# introspection modules that hand over frames, closures and class trees.
# `os` and `sys` stay importable (the CLI reads the environment and writes to
# stdout); only the names below are refused on them and everywhere else.
# `threading` is refused like `urllib`: one file (`lab/store.py`, the thread-local
# connection) may import it, and every other lab file is a finding.
LAB_FORBIDDEN_MODULES = frozenset(
    {
        "runpy",
        "pkgutil",
        "importlib",
        "builtins",
        "pickle",
        "cPickle",
        "_pickle",
        "marshal",
        "shelve",
        "dill",
        "ctypes",
        "_ctypes",
        "subprocess",
        "socket",
        "inspect",
        "gc",
        "types",
        "functools",
        "shutil",
        "io",
        "_thread",
        "threading",
        "_socket",
        "ssl",
        "code",
        "codeop",
        "imp",
        "zipimport",
        "pty",
        "multiprocessing",
        "asyncio",
        "http",
        "ftplib",
        "smtplib",
        "telnetlib",
        "xmlrpc",
        "socketserver",
        "webbrowser",
    }
)
# Attribute, function and imported names that reach a module table, a
# builtins table, a function's globals or its frame, a class's bases or subclass
# tree, a process or an arbitrary attribute.
LAB_FORBIDDEN_ATTRS = frozenset(
    {
        "modules",
        "__builtins__",
        "builtins",
        "__globals__",
        "__dict__",
        "__import__",
        "__loader__",
        "__spec__",
        "__subclasses__",
        "__mro__",
        "_getframe",
        "f_globals",
        "f_locals",
        "attrgetter",
        "methodcaller",
        "system",
        "popen",
        "fork",
        "forkpty",
        "kill",
        "startfile",
        "execl",
        "execle",
        "execlp",
        "execlpe",
        "execv",
        "execve",
        "execvp",
        "execvpe",
        "spawnl",
        "spawnle",
        "spawnlp",
        "spawnlpe",
        "spawnv",
        "spawnve",
        "spawnvp",
        "spawnvpe",
        "posix_spawn",
        "posix_spawnp",
    }
)


def _lab_name_forbidden(name: str) -> bool:
    """True when *name* is a name the lab must not spell."""
    return (
        name in LAB_FORBIDDEN_NAMES
        or name in LAB_FORBIDDEN_ATTRS
        or name.startswith(LAB_FORBIDDEN_PREFIXES)
    )


def _lab_depth(relative_path: str) -> int:
    """Directories between `lab/` and the file: `lab/feeds.py` -> 0, `lab/rules/band.py` -> 1."""
    return len(relative_path.split("/")) - 2


def _lab_module_allowed(module: str) -> bool:
    """True for the lab package itself and everything below it."""
    return module == LAB_PACKAGE or module.startswith(LAB_PACKAGE + ".")


def _lab_stdlib_module(module: str) -> bool:
    """True for a standard-library module path (`decimal`, `urllib.request`)."""
    top = module.split(".")[0]
    return top == "__future__" or top in sys.stdlib_module_names


def _lab_called_name(call: ast.Call) -> str:
    """The last part of the callee: `vars` for `vars(...)`, `__setattr__` for `object.__setattr__(...)`."""
    func = call.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return ""


def _lab_bindings(tree: ast.AST) -> tuple[frozenset[str], dict[str, str]]:
    """What the file binds itself: the names it stores to, and every lookup alias.

    The first is what the `modules` exemption hangs on: only a file that stores
    to a local `modules` has a module list rather than the module table.  An
    alias is a name assigned `getattr` or `setattr` (`g = getattr`, `g: object =
    getattr`) or a name assigned one of those aliases in turn (`h = g`), so a
    lookup cannot be smuggled past the literal-name rule through a second name.

    A chain may name an alias before the line that binds it, so the table is
    closed over its own result until it stops growing.
    """
    stored: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            stored.add(node.id)

    assignments: list[tuple[str, ast.expr]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    assignments.append((target.id, node.value))
        elif isinstance(node, ast.AnnAssign):
            if isinstance(node.target, ast.Name) and node.value is not None:
                assignments.append((node.target.id, node.value))

    aliases: dict[str, str] = {}
    growing = True
    while growing:
        growing = False
        for name, value in assignments:
            if name in aliases or not isinstance(value, ast.Name):
                continue
            if value.id in LAB_NAMED_LOOKUPS:
                aliases[name] = value.id
                growing = True
            elif value.id in aliases:
                aliases[name] = aliases[value.id]
                growing = True
    return frozenset(stored), aliases


def scan_lab_source(relative_path: str, source: str) -> list[str]:
    """One finding per way a lab file reaches the live account, else an empty list.

    *relative_path* is the file's path from the package root.  A path outside
    `lab/` is not lab code, so the scan says nothing about it.

    The name rule: names reached through syntax (identifiers, attribute names,
    definitions, arguments, keywords and imports) count wherever they appear; a
    string constant counts when it is exactly a forbidden name, or carries a
    forbidden prefix and no whitespace, so prose that merely uses the word is
    left alone.  An import of the exchange adapter counts as well — under its
    package path, under a relative path, or as the `exchange` name pulled out
    of the package — and is reported by the module it names.

    The import allowlist, because a module in hand is the live account in hand:

    * An absolute import is allowed only from the standard library
      (`sys.stdlib_module_names`, plus `__future__`) or from the lab package
      itself (`crow_coinbase.lab` and everything below it).  Every other
      `crow_coinbase.*` import is a finding — `import crow_coinbase`,
      `from crow_coinbase import api`, `from crow_coinbase.credentials import
      CredentialSlot` — and so is any third-party module.
    * `urllib` is a rule of its own: standard library, but only `lab/feeds.py`
      (the one module that fetches) may import it.  Anywhere else it is a
      finding.  `threading` is a rule of its own in the same way: only
      `lab/store.py` (the thread-local connection) may import it.
    * A star import is always a finding, absolute or relative: `from X import *`
      binds whatever `X` holds, which is the one import that names nothing the
      allowlist can check.
    * A relative import may climb no further than the lab package.  With
      `depth` the number of directories between `lab/` and the file
      (`lab/feeds.py` -> 0, `lab/rules/band.py` -> 1), a relative import at
      level L stays inside `lab/` while L <= depth + 1 and escapes when it is
      greater: `from . import store` in `lab/feeds.py` and `from ..sim import
      Gates` in `lab/rules/band.py` are lab code, while `from .. import api` in
      a top-level lab file, `from ..router import ExchangeRouter` in
      `lab/feeds.py` and `from ...credentials import X` in `lab/rules/band.py`
      are findings whatever they name.
    * A name reached without an import is a finding too: `importlib`, and calls
      to `vars`, `__import__`, `eval`, `exec` and `compile`, plus a subscript
      of `globals()`/`locals()`.  `getattr`/`setattr` are allowed only with a
      plain string literal for the name, so `getattr(module, "SIMULATOR",
      None)` passes and `getattr(mod, "Order" + "Gateway")` does not; a literal
      that is itself a forbidden name (`getattr(os, "system")`) is a finding.
      A name the file binds to `getattr`/`setattr` — `g = getattr`, `g: object
      = getattr`, or `h = g` — is refused wherever it is called, because the
      lookup has moved into a name the call no longer shows.
    * Calls to `globals()` and `locals()` are findings, not only subscripts.
    * Standard-library modules that are a way out are refused outright
      (`LAB_FORBIDDEN_MODULES`: `runpy`, `pkgutil`, `importlib`, `builtins`,
      `pickle`, `marshal`, `ctypes`, `subprocess`, `socket`, `inspect`, `gc`,
      `types`, `functools`, `shutil`, `io`, `_thread`, `threading`,
      `multiprocessing` and the like), and so are names that reach the module
      table, the builtins, a function's globals, its frame, a class's bases or
      subclass tree, an arbitrary attribute or a process
      (`LAB_FORBIDDEN_ATTRS`: `sys.modules`, `__builtins__`, `__globals__`,
      `__dict__`, `__subclasses__`, `__mro__`, `_getframe`, `f_globals`,
      `f_locals`, `operator.attrgetter`, `os.system`, `os.exec*`, `os.spawn*`,
      `os.fork` ...).  `os` and `sys` themselves stay importable for the CLI.
    * The plain name `modules` is exempt ONLY where the file also stores to it
      (`modules = _chosen_rules(args.rule)`, then `for module in modules:`):
      that is a list of rule modules.  A function, class, argument or keyword
      named `modules`, and a read of a `modules` the file never binds, are
      findings; `x.modules` always is.

    This is a best-effort CI guard against accidental reach-through, not a sandbox.
    """
    if not relative_path.startswith("lab/"):
        return []
    tree = ast.parse(source, filename=relative_path)
    findings: list[str] = []
    adapter = "crow_coinbase.exchange"
    depth = _lab_depth(relative_path)
    urllib_allowed = relative_path in LAB_URLLIB_FILES
    threading_allowed = relative_path in LAB_THREADING_FILES
    # `modules` and `getattr` are ordinary names only where the file makes them
    # ordinary: a local `modules` it stores to, and a name it binds to getattr.
    stored_names, lookup_aliases = _lab_bindings(tree)
    modules_local = "modules" in stored_names

    def add(node: ast.AST, name: str) -> None:
        findings.append(
            f"{relative_path}:{getattr(node, 'lineno', 0)}: "
            f"lab code references {name!r}"
        )

    def add_import(node: ast.AST, module: str, why: str) -> None:
        findings.append(
            f"{relative_path}:{getattr(node, 'lineno', 0)}: "
            f"lab code imports {module!r} ({why})"
        )

    def inspect(node: ast.AST, name) -> None:
        if isinstance(name, str) and name and _lab_name_forbidden(name):
            add(node, name)

    def is_adapter_module(module: str) -> bool:
        """True for the exchange adapter's module path, or one below it."""
        return module == adapter or module.startswith(adapter + ".")

    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            # `modules` is an ordinary variable name only in a file that binds
            # it as one; a read of it elsewhere is the module table in bare form.
            if not (node.id == "modules" and modules_local):
                inspect(node, node.id)
        elif isinstance(node, ast.Attribute):
            inspect(node, node.attr)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            inspect(node, node.name)
        elif isinstance(node, ast.arg):
            inspect(node, node.arg)
        elif isinstance(node, ast.keyword):
            inspect(node, node.arg)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                top = alias.name.split(".")[0]
                reached = False
                if is_adapter_module(alias.name):
                    add(node, alias.name)
                    reached = True
                for name in {alias.name, _last_part(alias.name), alias.asname}:
                    inspect(node, name)
                if reached:
                    continue
                if top == "threading" and not threading_allowed:
                    add_import(
                        node, alias.name, "threading is only allowed in lab/store.py"
                    )
                elif top in LAB_FORBIDDEN_MODULES and not (
                    top == "threading" and threading_allowed
                ):
                    add_import(node, alias.name, "a way around the allowlist")
                elif top == "urllib" and not urllib_allowed:
                    add_import(
                        node, alias.name, "urllib is only allowed in lab/feeds.py"
                    )
                elif top == "crow_coinbase":
                    if not _lab_module_allowed(alias.name):
                        add_import(node, alias.name, "not the lab package")
                elif not _lab_stdlib_module(alias.name):
                    add_import(node, alias.name, "not the standard library")
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if any(alias.name == "*" for alias in node.names):
                add_import(
                    node,
                    "." * node.level + module + ".*",
                    "a star import binds names the allowlist never sees",
                )
                continue
            reached = False
            if is_adapter_module(module):
                add(node, module)
                reached = True
            elif node.level >= 1 and (
                module == "exchange" or module.startswith("exchange.")
            ):
                add(node, module)
                reached = True
            if module:
                inspect(node, _last_part(module))
            for alias in node.names:
                if (
                    not reached
                    and alias.name == "exchange"
                    and (node.level >= 1 or module in ("", "crow_coinbase"))
                ):
                    add(
                        node,
                        f"{module}.{alias.name}" if module else alias.name,
                    )
                    reached = True
                for name in {alias.name, _last_part(alias.name), alias.asname}:
                    inspect(node, name)
            if reached:
                continue
            if node.level >= 1:
                if node.level > depth + 1:
                    add_import(
                        node,
                        "." * node.level + module,
                        f"level {node.level} climbs out of the lab package",
                    )
            elif module:
                top = module.split(".")[0]
                if top == "threading" and not threading_allowed:
                    add_import(
                        node, module, "threading is only allowed in lab/store.py"
                    )
                elif top in LAB_FORBIDDEN_MODULES and not (
                    top == "threading" and threading_allowed
                ):
                    add_import(node, module, "a way around the allowlist")
                elif top == "urllib" and not urllib_allowed:
                    add_import(
                        node, module, "urllib is only allowed in lab/feeds.py"
                    )
                elif top == "crow_coinbase":
                    if not _lab_module_allowed(module):
                        add_import(node, module, "not the lab package")
                elif not _lab_stdlib_module(module):
                    add_import(node, module, "not the standard library")
        elif isinstance(node, ast.Call):
            called = _lab_called_name(node)
            if called in LAB_DYNAMIC_CALLS or called in LAB_SCOPE_CALLS:
                add(node, called)
            elif called in LAB_NAMED_LOOKUPS:
                name = node.args[1] if len(node.args) > 1 else None
                if not (isinstance(name, ast.Constant) and isinstance(name.value, str)):
                    add(node, f"{called} with a name that is not a literal")
                elif _lab_name_forbidden(name.value):
                    add(node, f"{called} of {name.value!r}")
            elif isinstance(node.func, ast.Name) and called in lookup_aliases:
                add(node, f"{lookup_aliases[called]} through the name {called!r}")
        elif isinstance(node, ast.Subscript):
            value = node.value
            if isinstance(value, ast.Call) and _lab_called_name(value) in LAB_SCOPE_CALLS:
                add(node, f"{_lab_called_name(value)}()[...]")
        elif isinstance(node, ast.Constant):
            value = node.value
            if not isinstance(value, str) or not value:
                continue
            if value in LAB_FORBIDDEN_NAMES:
                add(node, value)
            elif value.startswith(LAB_FORBIDDEN_PREFIXES) and not any(
                char.isspace() for char in value
            ):
                add(node, value)
    return findings


def test_lab_tree_has_no_order_surface():
    """The lab tree comes back clean, and its rule and simulator files are in the walk."""
    files = sorted((SRC / "lab").rglob("*.py"))
    assert files, f"no python files found under {SRC / 'lab'}"

    scanned: set[str] = set()
    findings: list[str] = []
    for path in files:
        relative = path.relative_to(SRC).as_posix()
        scanned.add(relative)
        findings.extend(scan_lab_source(relative, path.read_text(encoding="utf-8")))

    # An empty or mis-rooted glob would make the findings assertion vacuous.
    for expected in (
        "lab/sim.py",
        "lab/gridsim.py",
        "lab/rules/band.py",
        "lab/rules/event_veto.py",
        "lab/__main__.py",
        "lab/feeds.py",
    ):
        assert expected in scanned, f"{expected} not scanned; saw {sorted(scanned)}"

    assert findings == [], "\n".join(findings)


LAB_NEGATIVE_CASES = [
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import runpy\nrunpy.run_module('x')"
        ),
        id="lab-runpy-import",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import pkgutil\npkgutil.resolve_name('a.b')"
        ),
        id="lab-pkgutil-import",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from pkgutil import resolve_name'
        ),
        id="lab-from-pkgutil",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import sys\nsys.modules['crow_coinbase.' + 'x']"
        ),
        id="lab-sys-modules-subscript",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from sys import modules'
        ),
        id="lab-sys-modules-from",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import sys\ngetattr(sys, 'modules')"
        ),
        id="lab-sys-modules-getattr",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from importlib import import_module'
        ),
        id="lab-importlib-via-import-module",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import importlib.util'
        ),
        id="lab-importlib-indirect-util",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "__builtins__['open']"
        ),
        id="lab-dunder-builtins-name",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'f.__builtins__'
        ),
        id="lab-dunder-builtins-attr",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import builtins'
        ),
        id="lab-builtins-import",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from builtins import open'
        ),
        id="lab-builtins-from",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "g = globals()\ng.get('x')"
        ),
        id="lab-globals-call",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'd = locals()'
        ),
        id="lab-locals-call",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'vars(mod)'
        ),
        id="lab-vars-dict",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import os\ngetattr(os, 'system')('ls')"
        ),
        id="lab-getattr-module-literal-dangerous",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "getattr(m, '__import__')"
        ),
        id="lab-getattr-literal-import",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "getattr(s, 'modules')"
        ),
        id="lab-getattr-literal-modules",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import operator\noperator.attrgetter('a.b')(x)"
        ),
        id="lab-operator-attrgetter",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from operator import attrgetter'
        ),
        id="lab-from-operator-attrgetter",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from operator import methodcaller'
        ),
        id="lab-operator-methodcaller",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import pickle'
        ),
        id="lab-pickle",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import marshal'
        ),
        id="lab-marshal",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import ctypes'
        ),
        id="lab-ctypes",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import subprocess'
        ),
        id="lab-subprocess",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from subprocess import run'
        ),
        id="lab-from-subprocess",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import os\nos.system('ls')"
        ),
        id="lab-os-system",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import os\nos.popen('ls')"
        ),
        id="lab-os-popen",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import os\nos.execv('/bin/sh', [])"
        ),
        id="lab-os-execv",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from os import execvp'
        ),
        id="lab-os-execvp-from",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "import os\nos.spawnl(0, 'a')"
        ),
        id="lab-os-spawn",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import os\nos.fork()'
        ),
        id="lab-os-fork",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import socket'
        ),
        id="lab-socket",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'from socket import create_connection'
        ),
        id="lab-from-socket",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import shelve'
        ),
        id="lab-shelve",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'import code'
        ),
        id="lab-code-module",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            'f.__globals__'
        ),
        id="lab-globals-attr-function",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            "b.__import__('os')"
        ),
        id="lab-dunder-import-attr",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            gw = OrderGateway()
            """
        ),
        id="lab-order-gateway-name",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            from ..gateway import OrderGateway
            """
        ),
        id="lab-order-gateway-import",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.place_limit(x)
            """
        ),
        id="lab-place-limit-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            def cancel_all(ex):
                pass
            """
        ),
        id="lab-cancel-function-name",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            getattr(ex, "cancel_orders")
            """
        ),
        id="lab-cancel-orders-string",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.create_order(x)
            """
        ),
        id="lab-create-order-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            deposit(1)
            """
        ),
        id="lab-deposit-name",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.limit_order_gtc(x)
            """
        ),
        id="lab-limit-order-gtc-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            x = {"place_limit": 1}
            """
        ),
        id="lab-place-limit-string",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            f(cancel=True)
            """
        ),
        id="lab-cancel-keyword",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.edit_order(x)
            """
        ),
        id="lab-edit-order-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            def edit_order_preview():
                pass
            """
        ),
        id="lab-edit-prefix-function",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.market_order_buy(x)
            """
        ),
        id="lab-market-order-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.limit_order_gtd(x)
            """
        ),
        id="lab-limit-order-gtd-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            getattr(ex, "limit_order_fok")
            """
        ),
        id="lab-limit-order-string",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            ex.preview_order(x)
            """
        ),
        id="lab-preview-order-attribute",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            import crow_coinbase.exchange
            """
        ),
        id="lab-import-exchange-module",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            from crow_coinbase.exchange import Exchange
            """
        ),
        id="lab-from-exchange-import",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            from crow_coinbase import exchange
            """
        ),
        id="lab-from-package-import-exchange",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            from ..exchange import Exchange
            """
        ),
        id="lab-relative-exchange-import",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            from .. import exchange
            """
        ),
        id="lab-relative-package-import-exchange",
    ),
    # ---- the CLI and the fetchers are lab code too
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            ex.place_limit(x)
            """
        ),
        id="lab-cli-place-limit-attribute",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            from crow_coinbase.exchange import MarketData
            """
        ),
        id="lab-cli-from-exchange-import",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            from ..exchange import Exchange
            """
        ),
        id="lab-cli-relative-exchange-import",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            gateway = OrderGateway()
            """
        ),
        id="lab-cli-order-gateway-name",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            client.cancel_orders(ids)
            """
        ),
        id="lab-cli-cancel-orders-attribute",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            ex.deposit(5)
            """
        ),
        id="lab-feeds-deposit-name",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from .. import exchange
            """
        ),
        id="lab-feeds-relative-package-import-exchange",
    ),
    # ---- the engine's other live-account modules are not lab code either
    #
    # The level arithmetic matters: `lab/rules/band.py` sits in the package
    # `crow_coinbase.lab.rules`, so its `from .` (level 1) is `lab/rules` and its
    # `from ..` (level 2) is still the lab package; only level 3 reaches the
    # engine root.  In `lab/feeds.py`, whose package is `crow_coinbase.lab`
    # itself, level 2 is already the engine root.
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from ..credentials import CredentialSlot
            """
        ),
        id="lab-relative-credentials-import",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from ...credentials import CredentialSlot
            """
        ),
        id="lab-relative-import-climbs-out-of-a-subpackage",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from ..router import ExchangeRouter
            """
        ),
        id="lab-relative-router-import",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from .. import api
            """
        ),
        id="lab-relative-package-import-api",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            from .. import gateway
            """
        ),
        id="lab-relative-package-import-gateway",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            from crow_coinbase.credentials import CredentialSlot
            """
        ),
        id="lab-absolute-credentials-import",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            from crow_coinbase import api
            """
        ),
        id="lab-absolute-package-import-api",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import crow_coinbase.gateway
            """
        ),
        id="lab-absolute-gateway-module",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import crow_coinbase
            """
        ),
        id="lab-absolute-package-import",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import requests
            """
        ),
        id="lab-third-party-import",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import urllib.request
            """
        ),
        id="lab-urllib-outside-feeds",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            import urllib.request
            """
        ),
        id="lab-cli-urllib-import",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import importlib
            """
        ),
        id="lab-importlib-import",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            from importlib import import_module
            """
        ),
        id="lab-from-importlib-import",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import sys

            vars(sys.modules)["Order" + "Gateway"]
            """
        ),
        id="lab-vars-lookup",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            globals()[next(iter(globals()), "gateway")]
            """
        ),
        id="lab-globals-lookup",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            getattr(mod, "Order" + "Gateway")
            """
        ),
        id="lab-getattr-computed-name",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            setattr(mod, name, value)
            """
        ),
        id="lab-setattr-computed-name",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            __import__("crow_coinbase.gateway")
            """
        ),
        id="lab-dunder-import-call",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            exec(read_source(db_path))
            """
        ),
        id="lab-exec-call",
    ),
    # ---- an attribute that reaches a table, a frame or a class tree
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            x.__dict__
            """
        ),
        id="lab-attr-dict",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            import sys
            sys._getframe()
            """
        ),
        id="lab-attr-getframe",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            f.f_globals
            """
        ),
        id="lab-attr-f-globals",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            f.f_locals
            """
        ),
        id="lab-attr-f-locals",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            C.__mro__
            """
        ),
        id="lab-attr-mro",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            C.__subclasses__()
            """
        ),
        id="lab-attr-subclasses",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            fn.__globals__
            """
        ),
        id="lab-attr-function-globals",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            m.__builtins__
            """
        ),
        id="lab-attr-module-builtins",
    ),
    # ---- a star import names nothing the allowlist can check
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from crow_coinbase.lab.store import *
            """
        ),
        id="lab-star-import-absolute",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from .store import *
            """
        ),
        id="lab-star-import-relative",
    ),
    # ---- the modules that hand over the interpreter
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import inspect
            inspect.stack()
            """
        ),
        id="lab-module-inspect",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import gc
            gc.get_objects()
            """
        ),
        id="lab-module-gc",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from types import FunctionType
            """
        ),
        id="lab-module-types",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import ctypes.util
            """
        ),
        id="lab-module-ctypes-submodule",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from functools import reduce
            """
        ),
        id="lab-module-functools",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import shutil
            """
        ),
        id="lab-module-shutil",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import io
            """
        ),
        id="lab-module-io",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import _thread
            """
        ),
        id="lab-module-thread-lowlevel",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            import threading
            """
        ),
        id="lab-module-threading-outside-store",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from subprocess import Popen
            """
        ),
        id="lab-module-subprocess-from",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            import multiprocessing
            """
        ),
        id="lab-module-multiprocessing",
    ),
    # ---- a name bound to getattr is a lookup wherever it is called
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            g = getattr
            g(mod, 'SIMULATOR')
            """
        ),
        id="lab-getattr-alias-call",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            g: object = getattr
            g(mod, 'SIMULATOR')
            """
        ),
        id="lab-getattr-alias-annotated-call",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            g = getattr
            h = g
            h(mod, 'SIMULATOR')
            """
        ),
        id="lab-getattr-alias-chained-call",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            g = setattr
            g(mod, 'SIMULATOR', 1)
            """
        ),
        id="lab-setattr-alias-call",
    ),
    # ---- `modules` is an ordinary name only where the file binds one
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            def modules():
                pass
            """
        ),
        id="lab-modules-function-name",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            class modules:
                pass
            """
        ),
        id="lab-modules-class-name",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            def f(modules):
                pass
            """
        ),
        id="lab-modules-argument",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            f(modules=1)
            """
        ),
        id="lab-modules-keyword",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            x = modules
            """
        ),
        id="lab-modules-read-without-binding",
    ),
]


LAB_ALLOWED_CASES = [
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from decimal import Decimal
            """
        ),
        id="lab-decimal-import",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            Order(side="BUY", qty=1)
            """
        ),
        id="lab-order-call",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            def rearm():
                "cancel the resting rung and place a new one"
                return None
            """
        ),
        id="lab-prose-docstring",
    ),
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            class Orders:
                pass
            """
        ),
        id="lab-orders-class",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            limit = 1
            edited = 2
            """
        ),
        id="lab-near-miss-names",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            x = "edit order flow"
            """
        ),
        id="lab-prose-string",
    ),
    pytest.param(
        "lab/sim.py",
        _module(
            """
            venue = "exchange"
            """
        ),
        id="lab-exchange-word-string",
    ),
    # ---- what the CLI and the fetchers do need to spell
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            def authorize(request):
                request.add_header("Authorization", "Token x")
                return request
            """
        ),
        id="lab-cli-authorization-header",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            def build_parser():
                parser = None
                parser.add_argument("--db")
                return parser
            """
        ),
        id="lab-cli-argparse-flag",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            import urllib.request
            """
        ),
        id="lab-feeds-urllib-import",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            def authorize(request):
                request.add_header("Authorization", "Token x")
                return request
            """
        ),
        id="lab-feeds-authorization-header",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            def build_parser():
                parser = None
                parser.add_argument("--db")
                return parser
            """
        ),
        id="lab-feeds-argparse-flag",
    ),
    # ---- what the lab may reach instead: its own package and the stdlib
    pytest.param(
        "lab/rules/band.py",
        _module(
            """
            from ..sim import Gates
            """
        ),
        id="lab-relative-parent-stays-in-lab",
    ),
    pytest.param(
        "lab/studies/buy_timing.py",
        _module(
            """
            from ..metrics import max_drawdown
            """
        ),
        id="lab-study-parent-stays-in-lab",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from .store import Bar
            """
        ),
        id="lab-relative-sibling-import",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from . import store
            """
        ),
        id="lab-relative-package-import-store",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            from crow_coinbase.lab.store import Bar
            """
        ),
        id="lab-absolute-lab-import",
    ),
    pytest.param(
        "lab/feeds.py",
        _module(
            """
            import urllib.request, urllib.error, urllib.parse
            """
        ),
        id="lab-feeds-urllib-stack",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import json, math, sqlite3
            """
        ),
        id="lab-stdlib-imports",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            getattr(module, "SIMULATOR", None)
            """
        ),
        id="lab-getattr-literal-name",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            import os, sys
            modules = [1]
            for module in modules:
                print(os.environ.get("X"), file=sys.stderr)
            sys.exit(0)
            """
        ),
        id="lab-os-sys-plain-use-and-modules-variable",
    ),
    pytest.param(
        "lab/__main__.py",
        _module(
            """
            modules = [1]
            for m in modules:
                pass
            """
        ),
        id="lab-modules-local-list",
    ),
    pytest.param(
        "lab/store.py",
        _module(
            """
            import threading
            _local = threading.local()
            """
        ),
        id="lab-store-threading-import",
    ),
]


@pytest.mark.parametrize("filename,source", LAB_NEGATIVE_CASES)
def test_lab_scan_flags_order_surface(filename: str, source: str) -> None:
    findings = scan_lab_source(filename, source)
    assert findings, f"{filename}: no finding for\n{source}"


@pytest.mark.parametrize("filename,source", LAB_ALLOWED_CASES)
def test_lab_scan_allows_plain_code(filename: str, source: str) -> None:
    findings = scan_lab_source(filename, source)
    assert findings == [], "\n".join(findings)


def test_lab_scan_is_scoped_to_lab():
    source = _module(
        """
        ex.place_limit(x)
        """
    )
    assert scan_lab_source("lab/rules/band.py", source) != []
    assert scan_lab_source("api.py", source) == []


def test_lab_scan_flags_a_cli_module_that_reaches_an_order():
    """A CLI module is lab code: reaching an order surface is a finding.

    The walk over the real tree covers `lab/__main__.py` once it is there; this
    is the negative case that keeps the scan from waving a CLI module through.
    """
    bad_cli = _module(
        """
        def run(argv):
            return exchange.place_limit(argv)
        """
    )
    findings = scan_lab_source("lab/__main__.py", bad_cli)
    assert findings
    assert all(finding.startswith("lab/__main__.py:") for finding in findings)