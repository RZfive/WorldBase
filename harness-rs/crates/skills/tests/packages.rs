use serde_json::json;
use std::fs;
use std::path::Path;
use worldbase_skills::SkillRegistry;

fn write(path: impl AsRef<Path>, content: impl AsRef<[u8]>) {
    fs::create_dir_all(path.as_ref().parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

#[test]
fn standard_package_registers_only_its_root_entry() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("report");
    write(root.join("SKILL.md"),
        "---\nname: report\ndescription: >-\n  Weekly\n  report\nallowed-tools: Read Bash(git status:*), Write\n---\nRead references/guide.md.");
    write(root.join("README.md"), "# Not the skill");
    write(root.join("agents/openai.yaml"), "name: metadata");
    write(root.join("references/example/SKILL.md"), "# Example");
    write(root.join("references/guide.md"), "# Guide");
    write(temp.path().join(".import-1/SKILL.md"), "# Pending");

    let registry = SkillRegistry::new(vec![temp.path().to_owned()]);
    let skills = registry.list().unwrap();
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0].name, "report");
    assert_eq!(skills[0].description, "Weekly report");
    assert_eq!(
        skills[0].allowed_tools,
        ["Read", "Bash(git status:*)", "Write"]
    );
    assert_eq!(registry.files_dir(&skills[0]).unwrap(), root);
    assert!(!registry.delete("report").unwrap());
    assert!(root.join("SKILL.md").is_file());
}

#[test]
fn managed_ids_keep_their_package_when_names_are_overridden() {
    let temp = tempfile::tempdir().unwrap();
    let installed = temp.path().join("installed");
    let workspace = temp.path().join("workspace");
    let package = installed.join("skill_notes_1");
    write(package.join("meta.json"),
        json!({"id":"skill_notes_1","name":"notes","entryFile":"wrapped/SKILL.md","tools":["read_file"]}).to_string());
    write(
        package.join("files/wrapped/SKILL.md"),
        "---\nname: notes\n---\nOriginal",
    );
    write(package.join("user.txt"), "Unrelated");
    write(
        workspace.join("local/SKILL.md"),
        "---\nname: notes\n---\nOverride",
    );
    let registry = SkillRegistry::new(vec![installed.clone(), workspace]);
    assert_eq!(registry.list().unwrap().len(), 1);
    assert_eq!(
        registry.get("notes").unwrap().unwrap().instructions,
        "Override"
    );
    let original = registry.get("skill_notes_1").unwrap().unwrap();
    assert_eq!(original.allowed_tools, ["read_file"]);
    let active = registry
        .active_instructions(&["skill_notes_1".into(), "notes".into(), "missing".into()])
        .unwrap();
    assert_eq!(
        active[0],
        format!(
            "[Skill directory: {}]\nOriginal",
            package.join("files/wrapped").display()
        )
    );
    assert!(active[1].ends_with("\nOverride"));
    assert_eq!(active.len(), 2);
    assert!(!registry.delete("notes").unwrap());
    let user_registry = SkillRegistry::new(vec![installed]);
    assert!(user_registry.delete("notes").unwrap());
    assert!(package.join("user.txt").is_file());
    assert!(!package.join("files").exists());
    assert!(user_registry.list().unwrap().is_empty());
}

#[test]
fn legacy_electron_wrapper_prefers_skill_over_cached_readme() {
    let temp = tempfile::tempdir().unwrap();
    let package = temp.path().join("skill_old");
    let files = package.join("files");
    let nested = files.join("repo/skills/report");
    write(
        package.join("meta.json"),
        r##"{"name":"Readme","content":"# Readme"}"##,
    );
    write(files.join("README.md"), "# Readme");
    write(
        nested.join("SKILL.md"),
        "---\nname: actual\n---\nRead assets/template.txt",
    );
    write(nested.join("example/SKILL.md"), "# Example");
    let registry = SkillRegistry::new(vec![temp.path().to_owned()]);
    let skill = registry.get("actual").unwrap().unwrap();
    assert_eq!(skill.instructions, "Read assets/template.txt");
    assert_eq!(registry.files_dir(&skill).unwrap(), nested);
    assert_eq!(
        registry.prompt_content(&skill).unwrap(),
        format!(
            "[Skill directory: {}]\nRead assets/template.txt",
            nested.display()
        )
    );
    assert_eq!(registry.list().unwrap().len(), 1);
}

#[test]
fn legacy_cached_document_keeps_its_files_directory_without_an_entry() {
    let temp = tempfile::tempdir().unwrap();
    let package = temp.path().join("skill_legacy");
    let files = package.join("files");
    write(
        package.join("meta.json"),
        r#"{"id":"skill_legacy","name":"legacy","content":"Read assets/guide.md"}"#,
    );
    write(files.join("assets/guide.md"), "# Guide");
    let registry = SkillRegistry::new(vec![temp.path().to_owned()]);
    let skill = registry.get("legacy").unwrap().unwrap();
    assert!(Path::new(&skill.path).is_file());
    assert_eq!(
        registry
            .active_instructions(&["skill_legacy".into()])
            .unwrap(),
        [format!(
            "[Skill directory: {}]\nRead assets/guide.md",
            files.display()
        )]
    );
}

#[test]
fn native_files_sidecar_is_not_registered_separately() {
    let temp = tempfile::tempdir().unwrap();
    let sidecar = temp.path().join("native_a1b2c3d4.files");
    write(
        temp.path().join("native_a1b2c3d4.yaml"),
        "name: native\ninstructions: Use scripts/guide.py",
    );
    write(sidecar.join("old-wrapper/SKILL.md"), "# Original");
    write(sidecar.join("old-wrapper/scripts/guide.py"), "print(42)");
    let registry = SkillRegistry::new(vec![temp.path().to_owned()]);
    let skill = registry.get("native_a1b2c3d4").unwrap().unwrap();
    assert_eq!(skill.name, "native");
    assert_eq!(registry.list().unwrap().len(), 1);
    assert_eq!(
        registry.files_dir(&skill).unwrap(),
        sidecar.join("old-wrapper")
    );
    assert!(registry.delete("native").unwrap());
    assert!(!sidecar.exists());
}

#[test]
fn untrusted_entries_cannot_read_files_outside_the_package() {
    let temp = tempfile::tempdir().unwrap();
    let skills = temp.path().join("skills");
    let outside = temp.path().join("secret");
    write(outside.join("SKILL.md"), "# Unrelated");
    for (id, entry) in [
        ("escape", "../../../secret/SKILL.md".into()),
        ("absolute", outside.join("SKILL.md")),
        ("link", "linked/SKILL.md".into()),
    ] {
        let package = skills.join(id);
        fs::create_dir_all(package.join("files")).unwrap();
        write(
            package.join("meta.json"),
            json!({"name":id,"entryFile":entry}).to_string(),
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside, skills.join("link/files/linked")).unwrap();
    let registry = SkillRegistry::new(vec![skills]);
    assert!(registry.list().unwrap().is_empty());
}
