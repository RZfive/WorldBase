//! Versioned window reads. Do not hash a complete, standalone range.
//! For a continuation, verify the bytes before consulting sheet names or
//! reading formulas. A harmless archive repack may also require a restart.
use super::fits;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, Metadata},
    io::Read,
    path::Path,
};

const CHANGED: &str = "Workbook changed during pagination. Discard previous pages and restart doc_parse with the original range or sheet_start and no workbook_version.";

pub(in crate::document) struct Version<'a> {
    path: &'a Path,
    initial: Option<Metadata>,
    verified: Option<String>,
}

fn matches(a: &Metadata, b: &Metadata) -> bool {
    if !b.is_file() || a.len() != b.len() || a.modified().ok() != b.modified().ok() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (a.dev(), a.ino(), a.ctime(), a.ctime_nsec())
            == (b.dev(), b.ino(), b.ctime(), b.ctime_nsec())
    }
    #[cfg(not(unix))]
    {
        a.created().ok() == b.created().ok()
    }
}

fn digest(path: &Path, initial: &Metadata) -> Result<String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path).context(CHANGED)?;
    ensure!(matches(initial, &file.metadata()?), CHANGED);
    let mut hash = Sha256::new();
    let mut input = file.take(initial.len());
    let mut buf = vec![0; 64 * 1024];
    while input.limit() > 0 {
        let n = input.read(&mut buf)?;
        ensure!(n > 0, CHANGED);
        hash.update(&buf[..n]);
    }
    ensure!(matches(initial, &input.get_ref().metadata()?), CHANGED);
    Ok(format!("{:x}", hash.finalize()))
}

impl<'a> Version<'a> {
    pub(in crate::document) fn start(path: &'a Path, input: &Value) -> Result<Self> {
        let is_book = path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("xlsx"));
        let supplied = input.get("workbook_version");
        if let Some(raw) = supplied {
            let text = raw.as_str().unwrap_or_default();
            ensure!(
                is_book && text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit())
                    && (input.get("sheet_start").is_some() ||
                        (input.get("sheet").is_some() && input.get("range").is_some())),
                "Use workbook_version with an .xlsx sheet and range or sheet_start, as supplied in next."
            );
        }
        let mut version = Self {
            path,
            initial: None,
            verified: None,
        };
        if is_book {
            let before = fs::metadata(path).context("Cannot inspect workbook.")?;
            ensure!(before.is_file(), "Expected an .xlsx file.");
            if let Some(token) = supplied {
                let current = digest(path, &before)?;
                ensure!(
                    current.eq_ignore_ascii_case(token.as_str().unwrap_or_default()),
                    CHANGED
                );
                version.verified = Some(current);
            }
            version.initial = Some(before);
        }
        Ok(version)
    }

    pub(in crate::document) fn finish(self, mut result: Value) -> Result<Value> {
        let Some(before) = self.initial else {
            return Ok(result);
        };
        let directory = result["sheet_count"].is_number();
        let cell_offset = result["next_cell_start"].as_u64();
        if directory || cell_offset.is_some() || result["next_range"].is_string() {
            let token = match self.verified {
                Some(value) => value,
                None => digest(self.path, &before)?,
            };
            if directory {
                if let Some(index) = result["next_sheet_start"].as_u64() {
                    result["next"] = json!({"sheet_start":index, "workbook_version":token});
                }
                result["workbook_version"] = json!(token);
            } else {
                result["next"] = json!({
                    "sheet":result["sheets"][0]["name"],
                    "range":if cell_offset.is_some() { &result["range"] } else { &result["next_range"] },
                    "include_layout":result["sheets"][0].get("layout").is_some(),
                    "workbook_version":token,
                });
                if let Some(offset) = cell_offset {
                    result["next"]["cell_start"] = json!(offset);
                }
            }
            ensure!(
                fits(&result),
                "Read a smaller range to fit the continuation."
            );
        }
        ensure!(
            matches(&before, &fs::metadata(self.path).context(CHANGED)?),
            CHANGED
        );
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn page() -> Value {
        json!({"kind":"xlsx","next_range":"B8:F44","sheets":[{"name":"台账", "layout":{"available":true}}]})
    }

    #[test]
    fn an_identical_copy_can_resume_but_a_same_length_edit_cannot() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let first = dir.path().join("a.xlsx");
        let copy = dir.path().join("b.xlsx");
        let bytes = vec![b'A'; 200_000];
        fs::write(&first, &bytes)?;
        fs::write(&copy, &bytes)?;
        let result = Version::start(&first, &json!({}))?.finish(page())?;
        let next = &result["next"];
        assert_eq!(next["range"], result["next_range"]);
        assert_eq!(next["include_layout"], true);
        assert_eq!(
            next["workbook_version"],
            format!("{:x}", Sha256::digest(&bytes))
        );
        let end = json!({"complete":true,"next_range":null});
        assert_eq!(Version::start(&copy, next)?.finish(end.clone())?, end);
        let mut newer = bytes;
        *newer.last_mut().unwrap() = b'B';
        fs::write(&copy, newer)?;
        let error = Version::start(&copy, next).err().unwrap();
        assert!(error.to_string().contains(CHANGED));
        let old_request = json!({"sheet":"台账","range":result["next_range"]});
        assert!(Version::start(&copy, &old_request)?.finish(page()).is_ok());
        Ok(())
    }

    #[test]
    fn directory_next_carries_an_index_and_allows_choosing_a_range() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("book.xlsx");
        fs::write(&file, b"example")?;
        let directory = json!({"sheet_count":70,"next_sheet_start":65,"sheets":[]});
        let out = Version::start(&file, &json!({}))?.finish(directory)?;
        assert_eq!(out["next"]["sheet_start"], 65);
        assert_eq!(out["next"]["workbook_version"], out["workbook_version"]);
        let end = Version::start(&file, &out["next"])?
            .finish(json!({"sheet_count":70,"next_sheet_start":null}))?;
        assert!(end.get("next").is_none());
        let select =
            json!({"sheet":"台账","range":"B2:F44","workbook_version":out["workbook_version"]});
        assert_eq!(
            Version::start(&file, &select)?.finish(page())?["next"]["sheet"],
            "台账"
        );
        fs::write(&file, b"changed")?;
        for input in [&out["next"], &select] {
            assert!(Version::start(&file, input).is_err());
        }
        Ok(())
    }

    #[test]
    fn detect_a_file_replaced_while_building_the_response() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("book.xlsx");
        for result in [page(), json!({"complete":true})] {
            fs::write(&file, b"origin")?;
            let reading = Version::start(&file, &json!({}))?;
            fs::write(&file, b"different")?;
            assert!(reading
                .finish(result)
                .unwrap_err()
                .to_string()
                .contains(CHANGED));
        }
        Ok(())
    }

    #[test]
    fn version_is_only_for_workbook_page_requests() {
        let token = "0".repeat(64);
        for input in [
            json!({"workbook_version":token}),
            json!({"sheet":"Tab","workbook_version":token}),
            json!({"sheet_start":1,"workbook_version":null}),
            json!({"sheet_start":1,"workbook_version":"abcd"}),
            json!({"sheet":"Tab","range":"A1","workbook_version":"z".repeat(64)}),
        ] {
            let err = Version::start(Path::new("missing.xlsx"), &input)
                .err()
                .unwrap();
            assert!(err.to_string().contains("workbook_version"));
        }
        assert!(Version::start(
            Path::new("note.docx"),
            &json!({"sheet_start":1,"workbook_version":token})
        )
        .is_err());
    }
}
