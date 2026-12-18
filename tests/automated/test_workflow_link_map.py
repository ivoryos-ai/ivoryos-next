"""The chain of linked workflows: what a workflow uses all the way down, who uses it all the way
up, and what its owner is told when something it uses changes (issues 111 and 112).

Before this, everything read one hop from the newest saved bodies. Workflow 3 links workflow 2,
which links workflow 1: saving workflow 1 warned about workflow 2 and never workflow 3, and nothing
in workflow 3 said that a workflow two links down had a new version.
"""

import time

import pytest
from httpx import AsyncClient, ASGITransport

from ivoryos_edge import workflows as wf
from ivoryos_edge.server import app

from test_workflow_links import body, link, step, workflows_dir, write  # noqa: F401


PIN = lambda version: {"mode": "pinned", "version": version}   # noqa: E731
LATEST = {"mode": "latest"}


def chain(workflows_dir):
    """wf3 -> wf2 -> wf1, each link pinned to the version that existed when it was made."""
    write(workflows_dir, "wf1", body(script=[step()]))
    write(workflows_dir, "wf2", body(script=[step(), link("wf1", ref=PIN(1))]))
    write(workflows_dir, "wf3", body(script=[link("wf2", ref=PIN(1)), step()]))


def names(nodes):
    return [n["name"] for n in nodes]


# --- down ---------------------------------------------------------------------------------------

def test_uses_follows_the_whole_chain(workflows_dir):
    chain(workflows_dir)

    uses = wf.link_map(workflows_dir, "wf3")["uses"]

    assert names(uses) == ["wf2"]
    assert names(uses[0]["uses"]) == ["wf1"]
    assert uses[0]["uses"][0]["uses"] == []
    assert uses[0]["version"] == 1 and uses[0]["mode"] == "pinned" and uses[0]["behind"] is False
    assert uses[0]["steps"] == 2


def test_a_pinned_link_is_read_at_its_version_not_the_newest(workflows_dir):
    """What a pinned link finds below it is what that version links. wf2 v2 drops its link to wf1,
    but wf3 still runs wf2 v1, so wf1 is still on wf3's chain."""
    chain(workflows_dir)
    write(workflows_dir, "wf2", body(script=[step(args={"n": 2})]))

    uses = wf.link_map(workflows_dir, "wf3")["uses"]

    assert uses[0]["version"] == 1 and uses[0]["head_version"] == 2 and uses[0]["behind"] is True
    assert names(uses[0]["uses"]) == ["wf1"]


def test_the_same_workflow_linked_twice_is_one_node_with_a_count(workflows_dir):
    write(workflows_dir, "wash", body(script=[step()]))
    write(workflows_dir, "screen", body(script=[link("wash", ref=PIN(1)), step(), link("wash", ref=PIN(1))]))

    uses = wf.link_map(workflows_dir, "screen")["uses"]

    assert names(uses) == ["wash"] and uses[0]["count"] == 2


def test_a_missing_link_is_marked_not_raised(workflows_dir):
    write(workflows_dir, "wash", body(script=[step()]))
    write(workflows_dir, "screen", body(script=[link("wash", ref=PIN(7)), link("gone")]))

    uses = wf.link_map(workflows_dir, "screen")["uses"]

    assert [(n["name"], n.get("missing")) for n in uses] == [("wash", True), ("gone", True)]
    kinds = {(c["kind"], c["name"]) for c in wf.link_map(workflows_dir, "screen")["changes"]}
    assert kinds == {("missing", "wash"), ("missing", "gone")}


def test_a_loop_on_disk_ends_the_walk(workflows_dir):
    """Refused at save time, but a file can be changed by hand; the walk must still end."""
    write(workflows_dir, "a", body(script=[step()]))
    write(workflows_dir, "b", body(script=[link("a")]))
    write(workflows_dir, "a", body(script=[link("b")]))

    uses = wf.link_map(workflows_dir, "a")["uses"]

    assert names(uses) == ["b"]
    assert uses[0]["uses"][0]["name"] == "a" and uses[0]["uses"][0]["cycle"] is True


def test_the_canvas_is_read_as_it_is_not_as_saved(workflows_dir):
    """The Designer sends the canvas, saved or not: a link just dropped is already on the map."""
    chain(workflows_dir)
    write(workflows_dir, "rinse", body(script=[step()]))

    edited = body(script=[link("wf2", ref=PIN(1)), link("rinse", ref=PIN(1))])
    result = wf.link_map(workflows_dir, "wf3", body=edited)

    assert names(result["uses"]) == ["wf2", "rinse"]
    assert result["saved"] is True and result["head_version"] == 1


def test_an_unnamed_canvas_has_a_map_too(workflows_dir):
    chain(workflows_dir)

    result = wf.link_map(workflows_dir, None, body=body(script=[link("wf2", ref=PIN(1))]))

    assert names(result["uses"]) == ["wf2"] and result["saved"] is False and result["users"] == []


# --- up -----------------------------------------------------------------------------------------

def test_users_include_the_ones_behind_a_direct_user(workflows_dir):
    """Issue 111: editing wf1 reaches wf3, through wf2."""
    chain(workflows_dir)

    users = wf.users(workflows_dir, "wf1")

    assert [(u["name"], u["direct"], u["via"]) for u in users] == [
        ("wf2", True, []),
        ("wf3", False, ["wf2"]),
    ]
    # Direct only, as before: this is what refuses a delete.
    assert wf.dependents(workflows_dir, "wf1") == ["wf2"]


def test_a_user_says_whether_it_follows_the_newest_version(workflows_dir):
    write(workflows_dir, "wash", body(script=[step()]))
    write(workflows_dir, "pinned", body(script=[link("wash", ref=PIN(1))]))
    write(workflows_dir, "follower", body(script=[link("wash", ref=LATEST)]))
    write(workflows_dir, "old style", body(script=[link("wash")]))   # no ref: resolves to the newest

    users = {u["name"]: u for u in wf.users(workflows_dir, "wash")}

    assert users["pinned"]["follows"] is False and users["pinned"]["versions"] == [1]
    assert users["follower"]["follows"] is True and users["follower"]["versions"] == []
    assert users["old style"]["follows"] is True


def test_a_user_that_pins_an_old_version_of_the_middle_is_still_a_user(workflows_dir):
    """wf2's newest version no longer links wf1, but wf3 runs wf2 v1, which does. Read from the
    newest bodies alone, wf3 would not be told about a change to wf1 that it runs."""
    chain(workflows_dir)
    write(workflows_dir, "wf2", body(script=[step(args={"n": 2})]))

    users = wf.users(workflows_dir, "wf1")

    assert [(u["name"], u["via"]) for u in users] == [("wf3", ["wf2"])]


def test_the_upward_tree_nests_users_by_what_they_link(workflows_dir):
    chain(workflows_dir)
    write(workflows_dir, "wf4", body(script=[link("wf1", ref=PIN(1))]))

    used_by = wf.link_map(workflows_dir, "wf1")["used_by"]

    assert sorted(names(used_by)) == ["wf2", "wf4"]
    wf2 = next(n for n in used_by if n["name"] == "wf2")
    assert names(wf2["used_by"]) == ["wf3"]
    assert wf2["link"] == {"mode": "pinned", "version": 1, "behind": False}


# --- what the owner is told ---------------------------------------------------------------------

def test_a_new_version_two_links_down_is_reported_with_its_path(workflows_dir):
    chain(workflows_dir)
    write(workflows_dir, "wf1", body(script=[step(args={"n": 2})]))

    changes = wf.link_map(workflows_dir, "wf3")["changes"]

    assert changes == [{
        "kind": "behind", "name": "wf1", "via": ["wf2"],
        "mode": "pinned", "version": 1, "head_version": 2,
    }]
    # And nothing changed for wf3: the pin still resolves to v1.
    expanded = wf.expand_workflow_blocks([link("wf3")], workflows_dir)
    assert all(s["params"].get("n") is None for s in expanded)


def test_a_followed_link_saved_after_its_user_is_reported(workflows_dir):
    write(workflows_dir, "wash", body(script=[step()]))
    write(workflows_dir, "screen", body(script=[link("wash", ref=LATEST)]))
    assert wf.link_map(workflows_dir, "screen")["changes"] == []

    time.sleep(0.01)
    write(workflows_dir, "wash", body(script=[step(args={"n": 2})]))

    changes = wf.link_map(workflows_dir, "screen")["changes"]
    assert [(c["kind"], c["name"], c["head_version"]) for c in changes] == [("followed", "wash", 2)]


def test_no_changes_when_everything_is_current(workflows_dir):
    chain(workflows_dir)
    assert wf.link_map(workflows_dir, "wf3")["changes"] == []
    assert wf.link_map(workflows_dir, "wf1")["changes"] == []


def test_overview_matches_the_single_map(workflows_dir):
    chain(workflows_dir)
    write(workflows_dir, "wf1", body(script=[step(args={"n": 2})]))

    overview = wf.link_overview(workflows_dir)

    for name in ("wf1", "wf2", "wf3"):
        single = wf.link_map(workflows_dir, name)
        assert overview[name]["users"] == single["users"]
        assert overview[name]["changes"] == single["changes"]


# --- endpoints ----------------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_links_endpoint_for_a_saved_workflow(api_workflows_dir):
    chain(api_workflows_dir)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        res = await ac.get("/api/workflows/wf2/links")
        missing = await ac.get("/api/workflows/nope/links")

    data = res.json()
    assert res.status_code == 200, res.text
    assert names(data["uses"]) == ["wf1"] and names(data["used_by"]) == ["wf3"]
    # Each workflow on the map says whether it still runs on this deck.
    assert "runs" in data["uses"][0]
    assert missing.status_code == 404


@pytest.mark.asyncio
async def test_links_endpoint_for_the_canvas(api_workflows_dir):
    chain(api_workflows_dir)
    canvas = body(script=[link("wf2", ref=PIN(1))])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        res = await ac.post("/api/workflow-links", json={"name": "", "body": canvas})

    assert res.status_code == 200, res.text
    assert names(res.json()["uses"]) == ["wf2"]


@pytest.mark.asyncio
async def test_a_workflow_named_links_can_still_be_saved(api_workflows_dir):
    """The canvas route has its own path, so it shadows no workflow name."""
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        res = await ac.post("/api/workflows/links", json=body(script=[step()]))
        listing = await ac.get("/api/workflows")

    assert res.json()["status"] == "success"
    assert "links" in [w["name"] for w in listing.json()["workflows"]]


@pytest.mark.asyncio
async def test_saving_and_the_listing_report_everyone_reached(api_workflows_dir):
    chain(api_workflows_dir)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        before = await ac.get("/api/workflows/wf1/dependents")
        saved = await ac.post("/api/workflows/wf1", json=body(script=[step(args={"n": 2})]))
        listing = await ac.get("/api/workflows")

    assert before.json()["dependents"] == ["wf2"]
    assert [u["name"] for u in before.json()["users"]] == ["wf2", "wf3"]
    assert [u["name"] for u in saved.json()["users"]] == ["wf2", "wf3"]

    rows = {w["name"]: w for w in listing.json()["workflows"]}
    assert rows["wf1"]["linked_by"] == ["wf2"]
    assert [u["name"] for u in rows["wf1"]["used_by"]] == ["wf2", "wf3"]
    assert [(c["kind"], c["name"]) for c in rows["wf3"]["link_changes"]] == [("behind", "wf1")]
    assert [(c["kind"], c["name"]) for c in rows["wf2"]["link_changes"]] == [("behind", "wf1")]


@pytest.mark.asyncio
async def test_the_run_preview_says_when_a_link_is_behind(api_workflows_dir):
    chain(api_workflows_dir)
    write(api_workflows_dir, "wf1", body(script=[step(args={"n": 2})]))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        res = await ac.post("/api/workflows/expand", json={"sequence": [link("wf3", ref=PIN(1))]})

    resolved = {l["name"]: l for l in res.json()["resolved_links"]}
    assert (resolved["wf1"]["version"], resolved["wf1"]["head_version"]) == (1, 2)
    assert (resolved["wf3"]["version"], resolved["wf3"]["head_version"]) == (1, 1)
