//! Translate a small set of loopback JSON inspections into a single bound project
//! GET. Neither the supplied Python nor the response is ever executed.
use anyhow::{ensure, Context};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

pub(super) struct Inspection {
    pub request: Value,
    pub port: u16,
    output: Output,
}

enum Output {
    Json,
    Count(Option<String>),
    Records(Vec<(String, Option<usize>)>),
}

impl Inspection {
    pub fn parse(input: &Value, project_id: &str) -> Option<Self> {
        // Use the normal workspace path exclusively. No project overrides,
        // extra grants, interpreter flags, environment or curl configuration.
        if input
            .as_object()?
            .keys()
            .any(|k| !matches!(k.as_str(), "command" | "cwd" | "timeout_seconds"))
        {
            return None;
        }
        if input.get("cwd").is_some_and(|cwd| cwd != "." && cwd != "") {
            return None;
        }
        let line = input["command"].as_str()?;
        if line.len() > 8192 || !line.starts_with("curl ") || !line.contains('|') {
            return None;
        }
        let (get, reader) = line.split_once('|')?;
        let mut get = get.trim_end().strip_prefix("curl ")?.trim_start();
        for flag in ["-s ", "-sS ", "-fsS "] {
            if let Some(rest) = get.strip_prefix(flag) {
                get = rest.trim_start();
                break;
            }
        }
        let status = r#"-w "\nHTTP_CODE=%{http_code}\n" "#;
        let url = get.strip_prefix(status).unwrap_or(get).trim();
        let url = unquote(url).unwrap_or(url);
        static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"^http://(?:localhost|127\.0\.0\.1):([0-9]{1,5})(/api/[a-zA-Z0-9._/?=&~-]+)$",
            )
            .unwrap()
        });
        let target = LOCAL.captures(url)?;
        let port = target[1].parse::<u16>().ok()?;
        let path = &target[2];
        if port == 0 || path.contains("..") {
            return None;
        }
        let reader = reader
            .trim()
            .strip_prefix("python3 ")
            .or_else(|| reader.trim().strip_prefix("python "))?;
        let output = if reader == "-m json.tool" && !get.starts_with(status) {
            Output::Json
        } else {
            parse_reader(
                unquote(reader.strip_prefix("-c ")?)?,
                get.starts_with(status),
            )?
        };
        let request = json!({"project_id":project_id,"method":"GET","path":path});
        Some(Self {
            request,
            port,
            output,
        })
    }

    pub fn finish(&self, receipt: Value) -> anyhow::Result<Value> {
        let status = receipt["status"].as_u64().context("缺少项目响应状态")?;
        let data = &receipt["body"];
        let stdout = match &self.output {
            Output::Json => data.to_string(),
            Output::Count(key) => {
                let value = match key {
                    Some(key) => data.get(key).context("缺少要计数的 JSON 字段")?,
                    None => data,
                };
                match value {
                    Value::Array(a) => a.len(),
                    Value::Object(o) => o.len(),
                    _ => anyhow::bail!("JSON 不是数组或对象"),
                }
                .to_string()
            }
            Output::Records(fields) => {
                let rows = data
                    .get("records")
                    .unwrap_or(data)
                    .as_array()
                    .context("JSON 缺少记录数组")?;
                let mut out = format!("HTTP_CODE={status}\nCOUNT={}\n", rows.len());
                for row in rows.iter().filter(|_| !fields.is_empty()) {
                    let mut values = Vec::new();
                    for (key, limit) in fields {
                        let v = row.get(key).context("JSON 记录缺少校验字段")?;
                        values.push(match limit {
                            Some(n) => v
                                .as_str()
                                .context("字段不是文本")?
                                .chars()
                                .take(*n)
                                .collect(),
                            None => v
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| v.to_string()),
                        });
                    }
                    out.push_str(&values.join(" | "));
                    out.push('\n');
                    ensure!(out.len() <= 40_000, "JSON 校验结果过长");
                }
                out
            }
        };
        ensure!(stdout.len() <= 40_000, "JSON 校验结果过长");
        Ok(
            json!({"stdout":stdout,"status":"completed","exitCode":0,"httpStatus":status,"validation":"call_project_api"}),
        )
    }
}

fn unquote(s: &str) -> Option<&str> {
    let quote = s.chars().next().filter(|c| matches!(c, '\'' | '"'))?;
    s.strip_prefix(quote)?.strip_suffix(quote)
}

// Recognize only complete, fixed data operations. Never silently discard
// assertions, extra statements or unsupported transforms.
fn parse_reader(source: &str, status: bool) -> Option<Output> {
    let source = source.replace(' ', "");
    let code = source
        .strip_prefix("importsys,json;")
        .or_else(|| source.strip_prefix("importjson,sys;"))?;
    if !status {
        // Count a top-level array/object or a named collection. The name
        // of an optional temporary must agree with the name being counted.
        let (binding, print) = match code.split_once(';') {
            Some((load, print)) => {
                let (name, expr) = load.split_once('=')?;
                if !name.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_')
                    || name.is_empty()
                    || !matches!(
                        expr,
                        "json.load(sys.stdin)" | "json.loads(sys.stdin.read())"
                    )
                {
                    return None;
                }
                (Some(name), print)
            }
            None => (None, code),
        };
        let counted = print.strip_prefix("print(len(")?.strip_suffix("))")?;
        let suffix = match binding {
            Some(name) => counted.strip_prefix(name)?,
            None => counted
                .strip_prefix("json.load(sys.stdin)")
                .or_else(|| counted.strip_prefix("json.loads(sys.stdin.read())"))?,
        };
        if suffix.is_empty() {
            return Some(Output::Count(None));
        }
        let field = unquote(suffix.strip_prefix('[')?.strip_suffix(']')?)?;
        return (!field.is_empty()
            && field
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        .then(|| Output::Count(Some(field.to_owned())));
    }
    let projection = code.strip_prefix(concat!(
        "raw=sys.stdin.read();body,code=raw.rsplit('HTTP_CODE=',1);d=json.loads(body);",
        "recs=d.get('records',d)ifisinstance(d,dict)elsed;",
        "print('HTTP_CODE='+code.strip());print('COUNT='+str(len(recs)));"
    ))?;
    if projection.is_empty() {
        return Some(Output::Records(Vec::new()));
    }
    let columns = projection
        .strip_prefix("[print(")?
        .strip_suffix(")forrinrecs]")?;
    static FIELD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^r\['([a-zA-Z0-9_]+)'\](?:\[:([0-9]{1,4})\])?$").unwrap());
    let mut fields = vec![];
    for column in columns.split(",'|',") {
        let captures = FIELD.captures(column)?;
        fields.push((
            captures[1].to_owned(),
            captures.get(2).and_then(|n| n.as_str().parse().ok()),
        ));
    }
    (fields.len() <= 16).then_some(Output::Records(fields))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHECK: &str = r#"curl -s -w "\nHTTP_CODE=%{http_code}\n" "http://localhost:52529/api/hotspots?date=2026-12-30" | python3 -c "import sys,json; raw=sys.stdin.read(); body,code=raw.rsplit('HTTP_CODE=',1); d=json.loads(body); recs=d.get('records',d) if isinstance(d,dict) else d; print('HTTP_CODE='+code.strip()); print('COUNT='+str(len(recs))); [print(r['id'],'|',r['category'],'|',r['region'],'|',r['title'][:40]) for r in recs]""#;

    #[test]
    fn verifies_record_count_and_columns_without_interpreting_data() {
        let plan = Inspection::parse(&json!({"command":CHECK}), "fixture").unwrap();
        assert_eq!(plan.port, 52529);
        assert_eq!(
            plan.request,
            json!({"project_id":"fixture","method":"GET","path":"/api/hotspots?date=2026-12-30"})
        );
        let receipt = plan.finish(json!({"status":200,"body":{"records":[{"id":42,"category":"A","region":"B","title":"样本".repeat(32)}]}})).unwrap();
        assert_eq!(
            receipt["stdout"],
            format!(
                "HTTP_CODE=200\nCOUNT=1\n42 | A | B | {}\n",
                "样本".repeat(20)
            )
        );
        for body in [json!({}), json!({"records":[{"id":1}]}), json!("not JSON")] {
            assert!(plan.finish(json!({"status":200,"body":body})).is_err());
        }
    }

    #[test]
    fn counts_a_named_collection_but_never_assumes_a_missing_field_is_empty() {
        let command = r#"curl -s http://127.0.0.1:5000/api/items | python3 -c "import json,sys; data=json.load(sys.stdin); print(len(data['items']))""#;
        let plan = Inspection::parse(&json!({"command":command}), "fixture").unwrap();
        assert_eq!(
            plan.finish(json!({"status":200,"body":{"items":[1,2]}}))
                .unwrap()["stdout"],
            "2"
        );
        assert!(plan.finish(json!({"status":200,"body":{}})).is_err());
        assert!(Inspection::parse(
            &json!({"command":command.replace("len(data", "len(other")}),
            "fixture"
        )
        .is_none());
    }

    #[test]
    fn refuses_unrecognized_scripts_options_hosts_and_extra_actions() {
        let get = "curl -s http://127.0.0.1:5000/api/items | python3 -m json.tool";
        assert!(Inspection::parse(&json!({"command":get}), "fixture").is_some());
        for cmd in [
            get.replace("127.0.0.1", "example.org"),
            get.replace("127.0.0.1", "localhost.evil.test"),
            get.replace(" -s ", " -L "),
            get.replace(" -s ", " -X POST "),
            get.replace("items", "../admin"),
            get.replace("items", "$(id)"),
            get.replace("python3 -m json.tool", "bash"),
            get.replace(" -m json.tool", ""),
            format!("{get}; echo x"),
            CHECK.replace("d=json.loads(body)", "d=eval(body)"),
            CHECK.replace("print('COUNT=", "exec(raw);print('COUNT="),
            CHECK.replace("r['id']", "r['id'].upper()"),
        ] {
            assert!(
                Inspection::parse(&json!({"command":cmd}), "fixture").is_none(),
                "{cmd}"
            );
        }
        for input in [
            json!({"command":get,"cwd":"../other"}),
            json!({"command":get,"project_id":"other"}),
            json!({"command":get,"program":"sh"}),
            json!({"command":get,"run_as_admin":true}),
        ] {
            assert!(Inspection::parse(&input, "fixture").is_none());
        }
    }
}
