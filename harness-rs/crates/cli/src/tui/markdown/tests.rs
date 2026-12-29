use super::*;

fn plain(input: &str, width: usize) -> String {
    let lines = render(input, width);
    for line in &lines {
        assert!(line.1.width() <= width, "{line:?} overflows {width}");
        assert!(!line.1.chars().any(char::is_control));
        let mut output = vec![];
        line.write(&mut output, width, false).unwrap();
        assert_eq!(output, line.1.as_bytes());
    }
    lines
        .into_iter()
        .map(|r| r.1)
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn styles_span_chinese_text_and_wrap_without_leaking_controls() {
    let input = "## 部署结果\n\n**检查**通过\n\n`cargo test` &amp; *报告* &#27;&#x202e;安全";
    let rows = render(input, 80);
    assert_eq!(
        rows[0],
        row(Style::Brand, "◈  ").then(Style::Title, "部署结果")
    );
    assert_eq!(
        rows[1],
        row(Style::Title, "检查").then(Style::Plain, "通过")
    );
    assert_eq!(rows.last().unwrap().0, Style::Star);
    let mut colored = vec![];
    rows[1].write(&mut colored, 80, true).unwrap();
    assert_eq!(colored, "\x1b[1m检查\x1b[0m通过".as_bytes());
    assert!(plain(input, 80).ends_with("cargo test & 报告 安全"));
    let rows = render("**甲乙丙**丁", 4);
    assert_eq!(rows[1], row(Style::Title, "丙").then(Style::Plain, "丁"));
}

#[test]
fn tasks_and_numbered_lists_keep_their_hanging_indents() {
    let input = "> - [x] first\n> - [ ] second\n\n9. 甲乙丙丁\n   - 子项\n10. 结束";
    let body = plain(input, 10);
    assert!(body.contains("│ ✓ first\n│ □ second"), "{body}");
    assert!(
        body.contains("9. 甲乙丙\n   丁\n   • 子项\n10. 结束"),
        "{body}"
    );
}

#[test]
fn preserve_actual_link_targets_code_and_graphemes_in_narrow_windows() {
    let url = "https://example.org/files?a=1&b=2";
    let path = "/tmp/报告 1/🧑‍💻.rs";
    let input =
        format!("[下载]({url})\n<{url}>\n`{path}`\n\n---\n\n```rust\n\t**原文**\n\n好\n```");
    let body = plain(&input, 64);
    assert!(
        body.contains(&format!("下载 ↗ {url}\n{url}\n{path}")),
        "{body}"
    );
    assert!(body.contains("╭─ rust\n│     **原文**\n│ \n│ 好\n╰─"));
    for width in 2..32 {
        let body = plain(&input, width);
        assert!(body.contains("🧑‍💻"));
        let joined = body.replace('\n', "");
        assert_eq!(joined.matches(url).count(), 2);
        assert!(joined.contains(path));
    }
}

#[test]
fn tables_keep_long_empty_and_extra_values_in_monochrome() {
    let input = "|名称|值|\n|:--|--:|\n|甲|123|\n|乙||\n|丙|987654321|extra|";
    let wide = plain(input, 70);
    assert!(wide.contains('┼'));
    assert!(wide.contains("987654321 │ extra"));
    let first = wide.lines().next().unwrap();
    assert_eq!(first.width(), wide.lines().nth(2).unwrap().width());
    for width in 2..22 {
        let body = plain(input, width);
        for word in ["甲", "乙", "丙", "1", "9", "x"] {
            assert!(body.contains(word), "{width} {body}");
        }
    }
}

#[test]
fn partial_streamed_constructs_render_at_every_boundary() {
    let input = "# 报告\n\n[详情](./file)\n\n|一|二|\n|-|-|\n|a|b|\n|c|\n\n> **标题**\n\n```sh\necho `hello`\n```";
    for (i, _) in input.char_indices() {
        plain(&input[..i], 12);
    }
}
