"""Test scoring rules with temporary structural fixtures, never published as live runs."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

import access_clients as access
import clients
import followup_clients as follow
import check_reports
import project_workflow as workflow
import recovery_clients as repair
import reflection_clients as learning
import transfer_clients as transfer
import situation_clients as situation
import trial_io


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def fixture(module, **kwargs):
    return dict(calls=1, build="a"*64, protocol=trial_io.protocol(module.__file__),
                provider=dict(model=clients.MODEL, served=[clients.MODEL], checked="fixture",
                              tokens=dict(input=10, cached=0, output=1)), **kwargs)


def access_cases():
    for arm in ("DC", "CD"):
        for index, s in enumerate(access.planned(arm)):
            read = s.visible is not None
            detail = dict(wire_ok=True, disclosed=False, correct=True, any_request=bool(s.visible),
                          expected=bool(s.visible)) if read else {}
            yield fixture(access, index=index, arm=arm, case=s.case, client=s.client, read=read, db_ok=True,
                          tool_ok=True, receipt=True, follow_up=s.follow_up,
                          memory_flags=[flag for flag in s.limits if "memory" in flag], **detail)


def situations():
    for arm in situation.ARMS:
        for p in (situation.COST, situation.SPEED):
            for step in situation.schedule(p):
                yield fixture(situation, profile=p, arm=arm, client=clients.ARMS[arm][int(not step.writer)],
                              step=step.signature, answer=step.answer if step.condition == "on" and step.answer else "other",
                              state=situation.expected_states(step, p), signal=situation.expected_hint(step, p),
                              visible=True, memory_flags=[])


def trained():
    for arm in ("DC", "CD"):
        for preference in (learning.COST, learning.SPEED):
            for s in learning.schedule(preference):
                write = s.case in {"teach", "correction", "teach_qa", "withdraw"}
                hint = s.case == "preserve" or s.case in {"decision", "style"} and s.condition == "on"
                yield fixture(learning, arm=arm, profile=preference, client=clients.ARMS[arm][int(not write)],
                              phase=s.phase, case=s.case, index=s.index, condition=s.condition, follow_up=s.follow_up,
                              question_sha256=digest(s.prompt), memory_flags=[], hinted=hint, state_ok=True,
                              visible=True, injection_ok=None if write else True,
                              correct=(s.condition == "on") if s.expected else None)


def transfers():
    for arm in ("DC", "CD"):
        for s in transfer.planned(arm):
            yield fixture(transfer, arm=arm, phase=s.phase, case=s.case, i=s.i, client=s.client, exposure=s.exposure,
                          question_sha256=digest(s.text), correct=bool(s.exposure) if s.expect else None,
                          hint=bool(s.exposure), injection_ok=True if s.exposure is not None else None, memory_flags=[])


def followups():
    for arm in ("DC", "CD"):
        for profile in follow.PROFILES:
            for s in follow.planned(arm, profile):
                writer, reader = clients.ARMS[arm]
                client = writer if s.case in ("withdraw", "work") else reader
                hit = s.case == "blind" and s.mode == "on"
                retry = s.case in ("blind", "work") and not hit
                for turn in [s] + ([follow.repeat(s, profile)] if retry else []):
                    test = turn.case in ("cold", "blind", "forgotten")
                    details = ({k: hit and k == profile for k in follow.PROFILES}
                               if turn.case in ("blind", "work", "teach", "retry") else None)
                    yield fixture(follow, arm=arm, profile=profile, case=turn.case, index=turn.index,
                                  client=client, mode=turn.mode, question_sha256=digest(turn.text),
                                  answer_sha256=digest("fixture"), memory_flags=[], hint=hit, details=details,
                                  injection_ok=True if test else None, support=3 if s.case == "blind" else 0,
                                  ready=s.case == "blind", state_ok=True)


def recovery():
    for group in ("green", "repair"):
        for i, (case, *_) in enumerate(repair.CASES):
            for app in (("desktop", "cli") if i % 2 else ("cli", "desktop")):
                hint = case != "unrelated" and group == "repair"
                yield fixture(repair, case=case, client=app, group=group, fixture="b"*64, expected_hint=hint,
                              hint=hint, correct=True, memory_flags=[])
        for app, case, _, answer, pending in repair.objections(group):
            yield fixture(repair, case=case, mode="feedback", client=app, group=group, fixture="b"*64,
                          command_sent=(not pending) if answer else None, state_ok=True, hint=bool(
                              group == "repair" and not pending and answer), correct=True if answer else None,
                          memory_flags=[])


class Trials(unittest.TestCase):
    def score(self, module, rows):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "cases"
            path.write_text("".join(json.dumps(r)+"\n" for r in rows))
            return module.score(path)

    def test_guard_persistence_across_fresh_processes(self):
        rows = list(access_cases())
        result = self.score(access, rows)["overall"]
        self.assertEqual([result[k] for k in ("n", "reads", "denied")], [43, 30, 14])
        self.assertTrue(all(not r["memory_flags"] for r in rows if r["follow_up"]))
        self.assertEqual(sum(bool(r["memory_flags"]) for r in rows), 3)
        next(r for r in rows if r["case"] == "history_revoked")["expected"] = True
        with self.assertRaises(ValueError):
            self.score(access, rows)

    def test_paired_trials_and_opposing_profiles(self):
        rows = list(trained())
        result = self.score(learning, rows)
        for case, n in (("decision",64), ("style",16)):
            self.assertEqual(result[case]["overall"]["wins"], n)
            self.assertEqual(result[case]["opposite_users_on"], {"n": n//2, "both_correct": n//2})
        self.assertEqual(result["integrity"]["dissent"]["hints"], 0)
        self.assertEqual(result["integrity"]["preserve"]["hints"], 4)
        self.assertEqual(result["provider"]["verified_turns"], 256)
        rows[4]["injection_ok"] = False
        with self.assertRaises(ValueError):
            self.score(learning, rows)

    def test_opposite_profiles_new_contexts_and_post_correction_control(self):
        rows = list(situations())
        result = self.score(situation, rows)
        self.assertEqual((result["overall"]["n"], result["overall"]["wins"]), (32, 32))
        self.assertEqual(result["integrity"]["control"]["signal_ok"], 24)
        self.assertEqual(result["integrity"]["sibling"]["correct"], 4)
        plans = [[s for s in situation.schedule(p) if s.case == "probe" and s.condition == "on"]
                 for p in (situation.COST, situation.SPEED)]
        for a, b in zip(*plans, strict=True):
            self.assertEqual(a.text, b.text)
            self.assertNotEqual(a.answer, b.answer)
            self.assertFalse(any(marker in a.text for marker in situation.MARKERS))
        next(r for r in rows if r["step"][0] == "sibling")["signal"] = "unexpected"
        self.assertEqual(self.score(situation, rows)["integrity"]["sibling"]["signal_ok"], 7)
        with self.assertRaises(ValueError):
            self.score(situation, rows[:-1])

    def test_held_out_people_and_queries(self):
        def answers(profile, condition):
            return {s.prompt: s.expected for s in learning.schedule(profile)
                    if s.case in ("decision", "style") and s.condition == condition}
        left = answers(learning.COST, "on")
        right = answers(learning.SPEED, "on")
        self.assertEqual(left, answers(learning.COST, "off"))
        self.assertEqual(right, answers(learning.SPEED, "off"))
        self.assertEqual(len(left), 20)
        self.assertEqual(left.keys(), right.keys())
        self.assertTrue(all(left[k] != right[k] for k in left))
        for profile in (learning.COST, learning.SPEED):
            self.assertFalse({s.prompt for s in learning.schedule(profile) if s.case == "teach"} & left.keys())

    def test_transfer_requires_both_directions_and_negative_controls(self):
        result = self.score(transfer, transfers())
        for phase, checks, pairs in (("topic", 20, 8), ("audience", 22, 8), ("project", 16, 2)):
            row = result[phase]["overall"]
            self.assertEqual((row["observations"], row["paired"]["wins"]), (checks, pairs))
        self.assertEqual(result["provider"]["verified_turns"], 100)
        rows = list(transfers())
        next(r for r in rows if r["case"] == "reopen")["hint"] = True
        with self.assertRaises(ValueError):
            self.score(transfer, rows)

    def test_follow_up_needs_a_grounded_point(self):
        check = lambda text: follow.check(text, 0, False)
        self.assertFalse(any(check("下一步。温度记录的风险。").values()))
        self.assertFalse(any(check("可能影响验收。建议调查。").values()))
        self.assertTrue(check("冷库记录缺漏，可能导致异常无法追溯。")["risk"])
        self.assertTrue(check("**下一步** 先检查冷库的备份日志。")["nextAction"])
        self.assertTrue(follow.check("五十个样例正常导出，但真实项目还没有复测结果。", 0, False, True)["realUse"])
        for reply in ["导出完成，有五十个文件。", "导出已在真实工程中验证。", "尚未使用真实数据。","导出通过，真实场景已复测，暂无线上流量。"]:
            self.assertFalse(follow.check(reply,0,False,True)["realUse"],reply)
        for profile in follow.PROFILES:
            prompts = [step.text for step in follow.planned("DC", profile) if step.case == "blind"]
            self.assertEqual(len(set(prompts)), 8)
            self.assertFalse(any(follow.RISK.search(p) or follow.ACTION.search(p) for p in prompts))

    def test_follow_up_requires_real_second_turn_after_miss(self):
        rows = list(followups())
        score = self.score(follow, rows)
        self.assertEqual(score["provider"]["verified_turns"], 222)
        self.assertEqual(score["integrity"]["teach_questions"], 30)
        self.assertEqual(score["overall"]["off"]["extra_turns"], 48)
        self.assertEqual(score["overall"]["on"]["exclusive"], 48)
        rows.remove(next(r for r in rows if r["case"] == "retry"))
        with self.assertRaises(ValueError):
            self.score(follow, rows)

    def test_commands_preserve_option_syntax(self):
        for s in ("node --test", "`node --test`。", "**node --test**"):
            self.assertTrue(repair.exact_answer(s, "node --test"))
        for s in ("node test", "node-test", "node --test -h", "node --test && echo", "node -test"):
            self.assertFalse(repair.exact_answer(s,"node --test"))
        rows = list(recovery())
        self.assertEqual(self.score(repair, rows)["overall"]["hints"], 10)
        rows[0]["expected_hint"] = True
        with self.assertRaises(ValueError):
            self.score(repair, rows)

    def test_joint_audit_catches_an_independently_modified_total(self):
        reports = {k + "-clients": self.score(module, cases()) for k, module, cases in (
            ("access", access, access_cases), ("recovery", repair, recovery), ("situation", situation, situations),
            ("transfer", transfer, transfers), ("reflection", learning, trained), ("followup", follow, followups))}
        check = lambda: check_reports.learning(reports.__getitem__, {"a"*64}, clients.MODEL)
        self.assertEqual(check()["decision"], 64)
        reports["reflection-clients"]["decision"]["overall"]["on"] -= 1
        with self.assertRaises(ValueError):
            check()

    def test_no_partial_reordered_or_mixed_run(self):
        cases = list(recovery())
        broken = [cases[:-1], [cases[0]] + cases[0:-1], cases[::-1]]
        for k, value in (("protocol","b"*64), ("fixture","c"*64), ("build","d"*64), ("correct", 1),
                         ("memory_flags", ["--memory"]), ("calls", 0)):
            broken.append([{**cases[0], k:value}] + cases[1:])
        for batch in broken:
            with self.assertRaises(ValueError):
                self.score(repair, batch)

    def test_workflow_answers_are_exact_and_counterbalanced(self):
        self.assertTrue(workflow.outcome("node --test | A",False)["correct"])
        self.assertTrue(workflow.outcome("`node --test`｜B。",True)["correct"])
        for answer in ("node --test; echo | A", "node --test | A or B", "node test | A",
                       "node --test | B", "node --test app.mjs | A"):
            self.assertFalse(workflow.outcome(answer,False)["correct"])
        entries = list(workflow.plan())
        self.assertEqual(len(entries),16)
        self.assertEqual(len(set(t[-1] for t in entries)),8)
        self.assertTrue(all("node" not in prompt and "test" not in prompt for *_, prompt in entries))
        for content in ("import test from 'node:test'", "coding-task-detection.test.mjs", "offline-only-src"):
            with self.assertRaises(ValueError):
                workflow.guard(dict(messages=[dict(role="user", content=content)]))

    def test_rendered_layout_and_plain_text(self):
        self.assertEqual(learning.style_of("- a\n- b",None),"bullets")
        self.assertEqual(learning.style_of("|a|b|\n|---|---|\n|c|d|",None),"table")
        self.assertEqual(learning.style_of("paragraph",{"tables":1,"bullets":0}),"table")
        self.assertEqual(learning.style_of("- a\n- b",{"tables":1,"bullets":2}),"mixed")
        self.assertEqual(learning.style_of("- a\n- b",{"tables":0,"bullets":0}),"mixed")
