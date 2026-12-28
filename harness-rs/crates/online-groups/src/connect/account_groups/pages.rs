//! A directory is one authorization snapshot, even when it spans several
//! HTTP reads. Never install a partial page or expose a continuation token.
use super::*;

const URL: &str = "/v1/me?groupTokens=1&compact=1&paged=1";
const PAGE_SIZE: usize = 40;
// A normal account fits in four pages. Older per-device memberships may
// exceed that count after migration, so bound both requests and total size.
const PAGE_LIMIT: usize = 40;
const MAX_BYTES: usize = 32 * 1024 * 1024;

fn cursor_parts(cursor: &str) -> Option<(&str, usize)> {
    let (version, position) = cursor.split_once('.')?;
    if version.len() != 64
        || !version
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return None;
    }
    let offset = position.parse::<usize>().ok()?;
    (offset > 0
        && offset < PAGE_SIZE * PAGE_LIMIT
        && offset % PAGE_SIZE == 0
        && offset.to_string() == position)
        .then_some((version, offset))
}

pub(in crate::connect) fn directory_path(path: &str) -> bool {
    path == URL
        || path
            .strip_prefix(URL)
            .and_then(|s| s.strip_prefix("&cursor="))
            .and_then(cursor_parts)
            .is_some()
}

fn verify(data: &Value, account: &str, me: &str, safety: &str) -> GroupResult<()> {
    if data["device"]["id"] != me
        || data["account"]["id"] != account
        || data["device"]["safetyCode"] != safety
    {
        return Err(invalid());
    }
    Ok(())
}

#[derive(Default)]
struct Pages {
    groups: Vec<Value>,
    version: Option<String>,
    bytes: usize,
}

impl Pages {
    fn extend(&mut self, data: &mut Value) -> GroupResult<Option<String>> {
        if data.get("officialGroups").is_some() {
            return Err(invalid());
        }
        let mut page = data
            .as_object_mut()
            .and_then(|o| o.remove("groupPage"))
            .ok_or_else(invalid)?;
        let next = page.get("cursor").ok_or_else(invalid)?;
        let groups = page
            .get("groups")
            .and_then(Value::as_array)
            .ok_or_else(invalid)?;
        if groups.is_empty()
            || groups.len() > PAGE_SIZE
            || self.groups.len() + groups.len() > PAGE_SIZE * PAGE_LIMIT
        {
            return Err(invalid());
        }
        let bytes = serde_json::to_vec(groups).map_err(|_| invalid())?.len();
        if self.bytes + bytes > MAX_BYTES {
            return Err(GroupError::unavailable(
                "账号群目录过大，已保留上次的群列表。",
            ));
        }
        let path = if next.is_null() {
            None
        } else {
            let raw = next.as_str().ok_or_else(invalid)?;
            let (version, offset) = cursor_parts(raw).ok_or_else(invalid)?;
            if groups.len() != PAGE_SIZE
                || offset != self.groups.len() + groups.len()
                || self
                    .version
                    .as_deref()
                    .is_some_and(|prior| prior != version)
            {
                return Err(invalid());
            }
            self.version = Some(version.to_owned());
            Some(format!("{URL}&cursor={raw}"))
        };
        self.bytes += bytes;
        self.groups
            .append(page["groups"].as_array_mut().ok_or_else(invalid)?);
        Ok(path)
    }
}

pub(super) async fn fetch(api: &Api, account: &str, me: &str, safety: &str) -> GroupResult<Value> {
    let mut data = api.get(URL).await?;
    verify(&data, account, me, safety)?;
    if data.get("groupPage").is_some() {
        let mut pages = Pages::default();
        let mut next = pages.extend(&mut data)?;
        while let Some(path) = next {
            // The service verifies that this device still has the same binding
            // and the directory has not changed. A conflict aborts the read.
            let mut response = api.get(&path).await?;
            verify(&response, account, me, safety)?;
            next = pages.extend(&mut response)?;
        }
        data["officialGroups"] = Value::Array(pages.groups);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(first: usize, n: usize, cursor: Option<String>) -> Value {
        json!({"account":{"id":"one"},"device":{"id":"me","safetyCode":"ok"},
            "groupPage":{"groups":(first..first+n).collect::<Vec<_>>(),"cursor":cursor}})
    }

    #[test]
    fn directory_merges_full_size_account_without_exposing_cursors() {
        let mut pages = Pages::default();
        let version = "a".repeat(64);
        for start in [0, 40, 80] {
            let mut data = page(start, 40, Some(format!("{version}.{}", start + 40)));
            verify(&data, "one", "me", "ok").unwrap();
            let url = pages.extend(&mut data).unwrap().unwrap();
            assert!(directory_path(&url));
            assert!(data.get("groupPage").is_none());
        }
        assert_eq!(pages.extend(&mut page(120, 10, None)).unwrap(), None);
        assert_eq!(
            Value::Array(pages.groups),
            json!((0..130).collect::<Vec<_>>())
        );
        assert!(directory_path(URL));
        assert!(!directory_path("/v1/me"));
        assert!(!directory_path(&format!(
            "{URL}&cursor={version}.40&leak=1"
        )));
    }

    #[test]
    fn directory_rejects_mixed_identity_incomplete_and_replayed_pages() {
        let version = "a".repeat(64);
        let mut data = page(0, 40, Some(format!("{version}.40")));
        for (account, me, safety) in [
            ("other", "me", "ok"),
            ("one", "other", "ok"),
            ("one", "me", "other"),
        ] {
            assert!(verify(&data, account, me, safety).is_err());
        }
        let mut pages = Pages::default();
        pages.extend(&mut data).unwrap();
        for cursor in [
            format!("{version}.40"),
            format!("{version}.120"),
            format!("{}.80", "b".repeat(64)),
            format!("{version}.080"),
            format!("{version}.80#foo"),
        ] {
            assert!(pages.extend(&mut page(40, 40, Some(cursor))).is_err());
        }
        assert!(pages.extend(&mut page(40, 41, None)).is_err());
        assert!(pages.extend(&mut page(40, 0, None)).is_err());
        assert!(pages
            .extend(&mut json!({"groupPage":{"groups":[1]}}))
            .is_err());
        assert!(pages
            .extend(&mut json!({"officialGroups":[],"groupPage":{"groups":[1],"cursor":null}}))
            .is_err());
        pages.bytes = MAX_BYTES;
        assert!(pages.extend(&mut page(40, 1, None)).is_err());
        assert_eq!(pages.groups.len(), 40);
    }
}
