//! Bounded, read-only XML access for information not exposed by the cell stream.
use crate::ops::worksheet_parts;
use anyhow::{ensure, Context, Result};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use zip::ZipArchive;

pub(super) const PART_BYTES: u64 = 16 * 1024 * 1024;
const METADATA_BYTES: u64 = 512 * 1024;

fn metadata(zip: &mut ZipArchive<File>, name: &str) -> Result<String> {
    let part = zip.by_name(name)?;
    ensure!(part.size() <= METADATA_BYTES, "oversized workbook metadata");
    let mut xml = String::new();
    part.take(METADATA_BYTES + 1).read_to_string(&mut xml)?;
    ensure!(
        xml.len() as u64 <= METADATA_BYTES,
        "oversized workbook metadata"
    );
    Ok(xml)
}

pub(super) fn with_sheet<T>(
    path: &Path,
    sheet: &str,
    inspect: impl FnOnce(&mut dyn BufRead) -> Result<T>,
) -> Result<T> {
    let mut zip = ZipArchive::new(File::open(path)?)?;
    let book = metadata(&mut zip, "xl/workbook.xml")?;
    let rels = metadata(&mut zip, "xl/_rels/workbook.xml.rels")?;
    let paths = worksheet_parts(&book, &rels)?;
    let entry = zip.by_name(paths.get(sheet).context("unknown worksheet")?)?;
    ensure!(entry.size() <= PART_BYTES, "oversized sheet");
    let mut reader = BufReader::new(entry.take(PART_BYTES + 1));
    inspect(&mut reader)
}
