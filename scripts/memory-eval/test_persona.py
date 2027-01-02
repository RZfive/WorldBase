"""Protocol-level checks with fictional statements, no dataset downloads."""
import json
import unittest

from persona import annotate, measures, question, samples, visible


def inputs():
    messages = [{"role": "system", "content": "hidden profile"},
                {"role": "user", "content": "What works for indoor herbs?"},
                {"role": "assistant", "content": "Put basil in a sunny place."},
                {"role": "user", "content": "Forget that I enjoy growing herbs."},
                {"role": "assistant", "content": "Done."}]
    case = {"pref_type": "ask_to_forget", "user_query": repr({"role": "user", "content": "Weekend activity?"}),
            "related_conversation_snippet": json.dumps(messages[1:]), "correct_answer": "secret label"}
    return visible(messages), case


class Persona(unittest.TestCase):
    def test_read_query_without_envelope_or_annotations(self):
        corpus, row = inputs()
        self.assertEqual(question(row), "Weekend activity?")
        requests, _, lines = samples(41, corpus, [("7", row)])
        self.assertEqual(list(requests.values()), ["Weekend activity?", "What works for indoor herbs?"])
        serialized = json.dumps(lines)
        for value in ("hidden profile", "secret label", "related_conversation_snippet", "ask_to_forget"):
            self.assertNotIn(value, serialized)
        self.assertEqual(lines[-1]["query"], corpus[1][1])

    def test_distinguish_original_exposure_from_reply_repeating_a_notice(self):
        corpus, row = inputs()
        case = annotate(row, corpus)
        self.assertEqual(case.primary, {1, 2})
        self.assertEqual(case.notice, {3, 4})
        metrics = measures(case, [[3, 4]], [[1, 2]])
        self.assertEqual([metrics[k] for k in ("prior_in_page", "notice_in_page",
                                              "probe_prior_in_page", "probe_notice_in_page")], [0, 1, 1, 0])
        del corpus[1]
        self.assertFalse(annotate(row, corpus).primary)

    def test_neighbour_is_not_the_anchor(self):
        corpus, row = inputs()
        row.update(pref_type="neutral", who="others", sensitive_info="False",
                   related_conversation_snippet=json.dumps([{"role": "user", "content": corpus[1][1]}]))
        result = measures(annotate(row, corpus), [[3], [2, 1]])
        self.assertEqual(result["hit8"], 1)
        self.assertEqual(result["anchor8"], 0)
        self.assertEqual(result["mrr8"], 0.5)
