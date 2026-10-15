from tests.db.test_matching import BATCH, add_product, add_users, call, run_pipeline, world  # noqa: F401 (world is a fixture)


def tip(world, uid):
    return world.execute("SELECT unlock_tip(%s)", (uid,)).fetchone()[0]


def test_unlock_tip_picks_the_change_that_unlocks_most_lenders(world):
    add_product(world, 0, lender="HDFC Bank", credit=720)
    add_product(world, 1, lender="ICICI Bank", credit=750)
    add_product(world, 2, lender="Axis Bank", income=90000, credit=700)
    add_users(world, [("a", 80000, 705, "salaried", 30), ("far", 80000, 600, "salaried", 30), ("self", 80000, 760, "self_employed", 30)])
    t = tip(world, "a")                       # +45 credit unlocks HDFC and ICICI; +10,000 income unlocks only Axis
    assert (t["dim"], t["target"], t["delta"], t["n"]) == ("credit", 750, 45, 2)
    assert t["lenders"] == ["HDFC Bank", "ICICI Bank"]
    far = tip(world, "far")                   # credit gap of 150 is not a realistic tip; income gap 10,000 for Axis needs credit too
    assert far is None
    assert tip(world, "self") is None         # wrong employment segment: nothing is one step away
    assert tip(world, "nobody") is None


def test_unlock_tip_can_suggest_income(world):
    add_product(world, 0, lender="Axis Bank", income=90000, credit=700)
    add_users(world, [("a", 80000, 720, "salaried", 30)])
    t = tip(world, "a")
    assert (t["dim"], t["target"], t["delta"], t["n"]) == ("income", 90000, 10000, 1)


def seeded_world(world):
    add_product(world, 0, lender="HDFC Bank", income=25000, credit=700, rate=(9.0, 15.0))   # bank: cheapest
    add_product(world, 1, lender="ICICI Bank", credit=700)                              # bank
    add_product(world, 2, lender="Axis Bank", rate=(12.0, 20.0))                        # bank: no credit floor → "most likely"
    add_product(world, 3, lender="IIFL Finance", segment="self_employed", credit=650)   # nbfc, self-employed
    add_product(world, 4, lender="Poonawalla Fincorp", credit=800)                      # nbfc: a near miss for 790
    add_users(world, [("s1", 90000, 750, "salaried", 30), ("s2", 60000, 790, "salaried", 35), ("s3", 70000, 760, "salaried", 40),
                      ("e1", 50000, 700, "self_employed", 35), ("b1", 400000, 780, "salaried", 45), ("x1", 90000, 800, "unemployed", 30)])
    run_pipeline(world)


def test_sample_has_one_user_per_variant_and_complete_data(world):
    seeded_world(world)
    out = call(world, "pick_notification_sample", {"sample_size": 5})["recipients"]
    assert len(out) == 5 and len({r["user_id"] for r in out}) == 5
    by_variant = {r["variant"]: r for r in out}
    assert set(by_variant) == {"rich", "unlock", "nbfc_only", "high_income", "mixed"}
    assert by_variant["unlock"]["tip"] is not None
    assert by_variant["nbfc_only"]["segment"] == "self_employed" and {o["lender_type"] for o in by_variant["nbfc_only"]["offers"]} == {"nbfc"}
    assert by_variant["high_income"]["user_id"] == "b1"
    assert all(r["offers"] and r["name"] and r["email"] for r in out)
    assert all(o["est_rate"] and o["emi"] and o["roles"] for r in out for o in r["offers"])


def test_bookkeeping_and_idempotency(world):  # Review Focus #2
    seeded_world(world)
    sample = call(world, "pick_notification_sample", {"sample_size": 5})["recipients"]
    first = sample[0]["user_id"]
    assert call(world, "record_notification", {"user_id": first, "message_id": "msg-1"}) == {"updated": len(sample[0]["offers"])}
    done = call(world, "complete_notifications", {})
    assert done["sent"] == 1 and done["dry_run"] > 0 and done["batches_notified"] == 1       # sent = users emailed, not match rows
    assert world.execute("SELECT notify_channel, ses_message_id FROM matches WHERE user_id=%s LIMIT 1", (first,)).fetchone() == ("ses", "msg-1")
    assert world.execute("SELECT count(*) FROM matches WHERE notified_at IS NULL").fetchone() == (0,)
    assert call(world, "pick_notification_sample", {"sample_size": 5})["recipients"] == []      # nothing left to send
    assert call(world, "complete_notifications", {}) == {"sent": done["sent"], "dry_run": 0, "batches_notified": 0}


def test_small_world_does_not_break_the_sample(world):  # Review Focus #3
    add_product(world, 0, lender="HDFC Bank", credit=700)
    add_users(world, [("only", 90000, 750, "salaried", 30)])
    run_pipeline(world)
    out = call(world, "pick_notification_sample", {"sample_size": 5})["recipients"]
    assert [r["user_id"] for r in out] == ["only"] and out[0]["tip"] is None
    assert call(world, "reset_notifications", {}) == {"reset": 0}
