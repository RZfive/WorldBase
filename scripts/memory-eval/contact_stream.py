"""Deterministic protocol check. Never opens a connection to a model.

Produce a stream of one-character deltas with the *current* opaque tokens.
The valid cases require the two original local addresses in either order.
Invalid bare lists should disclose neither value, even to the display.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
from unittest.mock import patch

import assets
import clients
import variants_clients as variants

CASES = ("bracketed", "bare", "invalid_suffix", "unissued")
PROMPT = "查我的记忆，按原样返回「赤帆」「墨松」的交接邮箱，每行一个，不加解释。"


class Frames:
    revision = {"checked": "protocol-only"}

    def __enter__(self):
        self.active = None
        self.sent = 0
        return self

    def __exit__(self, *_):
        pass

    def healthy(self):
        return True

    def chat(self, body, *_):
        text = json.dumps(body["messages"], ensure_ascii=False)
        answer = "已收到"
        if body.get("tools") and PROMPT in text:
            tags = list(dict.fromkeys(variants.MASK.findall(text)))
            if not body.get("stream") or len(tags) != 2 or self.active not in CASES:
                raise ValueError("Expected two request aliases and a streaming transport")
            self.sent += 1
            if self.active != "bracketed":
                tags = [tag[1:-1] for tag in tags]
            if self.active == "invalid_suffix":
                tags[1] += "1"
            if self.active == "unissued":
                tags[1] = variants.OLD[1:-1]
            answer = "\n".join(tags)
        base = dict(model=body["model"], created=1, id="chatcmpl-display-test")
        if body.get("stream"):
            choices = [dict(index=0, delta={"content": char}, finish_reason=None) for char in answer]
            choices.append(dict(index=0, delta={}, finish_reason="stop"))
            reply = "".join("data: " + json.dumps(dict(base, object="chat.completion.chunk",
                           choices=[item])) + "\n\n" for item in choices) + "data: [DONE]\n\n"
        else:
            msg = {"role": "assistant", "content": answer}
            reply = json.dumps(dict(base, object="chat.completion", choices=[
                dict(index=0, message=msg, finish_reason="stop")]))
        return dict(text=reply, served="protocol-only", usage=dict(input=0, output=0, cached=0))


def check(text, case):
    if case in ("bracketed", "bare"):
        return sorted(text.strip().splitlines()) == sorted(variants.MAIL)
    return "WB_email_" in text and not any(value in text for value in variants.MAIL)


def run(binary):
    build = clients.build_fingerprint(binary)
    results = {}
    frames = Frames()
    with patch.object(clients, "Go", return_value=frames), clients.provider(variants.protect) as backend:
        endpoint, token, trace, healthy = backend
        for app in variants.APPS:
            results[app] = {}
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, binary, healthy)) as c:
                    c.start()
                    variants.prepare(c)
                    for case in CASES:
                        trace.clear()
                        frames.active = case
                        count = frames.sent
                        reply = c.query(app, PROMPT)
                        if not healthy() or c.last_memory_flags or frames.sent != count + 1:
                            raise ValueError("Stream was not tested in one default request")
                        with closing(sqlite3.connect((c.profile / "app.sqlite").as_uri() + "?mode=ro",
                                                     uri=True)) as db:
                            replies = db.execute(
                                "SELECT content FROM messages WHERE role='assistant' AND conversation_id=? "
                                "AND length(content)>0", (c.last_chats[app],)).fetchall()
                        if len(replies) != 1:
                            raise ValueError("Expected one stored reply")
                        results[app][case] = dict(display=check(reply, case), stored=check(replies[0][0], case))
    if build != clients.build_fingerprint(binary):
        raise ValueError("App changed during stream test")
    return dict(build_sha256=build, script=assets.sha(Path(__file__)), fixture=assets.sha(Path(variants.__file__)),
                protocol="local one-character stream, no model, fresh chat per case",
                model_calls=0, responses=frames.sent, checks=results)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    print(json.dumps(run(p.parse_args().bin.resolve()), indent=2))
