//! Measurements can answer a question even when the result is expressed
//! in units and the earlier plan repeats more of the user's exact words.
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn requested(query: &str) -> bool {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        \b(?:how\s+(?:long|fast|much|many)|duration|speed(?:up)?|faster|latency|throughput|
         performance|timings?|slower|cost|size|seconds?|elapsed|time\s+(?:did|taken|spent))\b
        |多快|耗时|多久|多少|用了多|性能|慢了|提速|倍速|速度|大小|延迟|吞吐|占用
    ",
        )
        .unwrap()
    });
    ASK.is_match(query)
}

pub(super) fn reported(text: &str) -> bool {
    static VALUE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        [0-9]\s*(?:%|×|毫秒|秒|分钟|倍|小时|字节|条|行|个|
            (?:ns|ms|μs|µs|s|x|h|hrs?|hours?|mins?|minutes?|secs?|seconds?|[kmgpt]i?b|
               rows?|tokens?|turns?|items?|requests?|req/s|ops/s|qps|fps|hz)(?-u:\b))
        |\b[0-9]{1,2}:[0-9]{2}:[0-9]{2}\b
    ",
        )
        .unwrap()
    });
    VALUE.is_match(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers_without_evidence_of_an_amount_are_not_measurements() {
        for q in [
            "导入用了多久？",
            "What was the latency?",
            "How much faster was the new build?",
        ] {
            assert!(requested(q));
        }
        for text in [
            "The fix made this 2.5x faster",
            "耗时 74 毫秒",
            "Reduced from 4GB to 256 MiB.",
            "Took 9.3 seconds.",
            "减少 30%",
        ] {
            assert!(reported(text), "{text}");
        }
        for text in [
            "issue #1234",
            "file 42_settings",
            "9 stores in the database",
            "15th January 2024",
        ] {
            assert!(!reported(text), "{text}");
        }
        assert!(!requested("Which version did we ship?"));
    }
}
