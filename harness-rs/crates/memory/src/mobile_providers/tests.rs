use super::*;
use crate::Store;
use serde_json::json;
use std::os::unix::fs::{symlink, PermissionsExt};

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("wb-test-{}", uuid::Uuid::new_v4()));
        DirBuilder::new().mode(0o700).create(&root).unwrap();
        Self(root)
    }

    fn store(&self) -> Store {
        Store::open(&self.0.join("app.sqlite")).unwrap()
    }

    fn in_memory(&self) -> Store {
        let mut store = self.store();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        *store.conn.get_mut().unwrap() = conn;
        store
    }

    fn key(&self) -> PathBuf {
        self.0
            .join("online-groups/connect")
            .join(KEY_DIR)
            .join(DEVICE_KEY)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn config() -> Value {
    json!({
        "activeProviderId": "a",
        "providers": [
            {"id":"a","name":"First","baseUrl":"https://first.example.test",
             "apiProtocol":"openai-chat","apiKey":"sample-secret-one","activeModel":"m1"},
            {"id":"wbk-account-b","name":"Imported","baseUrl":"https://second.example.test",
             "apiProtocol":"anthropic","apiKey":"sample-secret-two","models":[{"id":"m2"}]},
            {"id":"c","name":"Local","apiKey":""},
        ]
    })
}

fn row(store: &Store) -> Value {
    let raw: String = store
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT value FROM settings WHERE key='providers'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    serde_json::from_str(&raw).unwrap()
}

fn put_raw(store: &Store, value: &Value) {
    store
        .conn
        .lock()
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings VALUES ('providers', ?1)",
            [value.to_string()],
        )
        .unwrap();
}

fn read(store: &Store) -> Value {
    store.get_setting("providers").unwrap().unwrap()
}

#[test]
fn android_publish_recovers_empty_directory_and_never_replaces_a_winner() {
    let dir = Sandbox::new();
    // A previously denied hard link leaves a protected but empty directory.
    let path = key_path(&dir.0, true).unwrap();
    let key_dir = path.parent().unwrap();
    let connect = key_dir.parent().unwrap();
    assert_eq!(fs::read_dir(key_dir).unwrap().count(), 0);

    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        for id in 1..=4 {
            let (barrier, path) = (&barrier, &path);
            scope.spawn(move || {
                barrier.wait();
                publish_private(path, &[id; 32]).unwrap();
            });
        }
    });
    let saved = fs::read(&path).unwrap();
    assert!((1..=4).any(|id| saved == [id; 32]));
    assert_eq!(fs::metadata(key_dir).unwrap().mode() & 0o777, 0o700);
    assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(&path).unwrap().nlink(), 1);
    assert_eq!(fs::read_dir(connect).unwrap().count(), 1);
    assert!(device_key(&dir.0, false).is_ok());

    fs::write(&path, b"damaged").unwrap();
    publish_private(&path, &[5; 32]).unwrap();
    assert!(device_key(&dir.0, true).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"damaged");
    assert_eq!(fs::read_dir(connect).unwrap().count(), 1);
}

#[test]
fn sqlite_and_wal_only_receive_ciphertext_and_reopening_preserves_provider_semantics() {
    let dir = Sandbox::new();
    let store = dir.store();
    let cfg = config();
    store.set_setting("providers", &cfg).unwrap();
    let key = fs::read(dir.key()).unwrap();
    assert_eq!(key.len(), 32);
    assert_eq!(fs::metadata(dir.key()).unwrap().mode() & 0o777, 0o600);
    let raw = row(&store);
    let rows = &raw["providers"];
    let nonce = |entry: &Value| {
        let packet = entry[SEALED].as_str().unwrap().strip_prefix("v1.").unwrap();
        STANDARD.decode(packet).unwrap()[..NONCE_LEN].to_vec()
    };
    assert_eq!(rows[0]["apiKey"], "");
    assert_eq!(rows[1]["apiKey"], "");
    assert_ne!(nonce(&rows[0]), nonce(&rows[1]));
    assert!(rows[2].get(SEALED).is_none());
    assert_eq!(read(&store), cfg);
    store.set_setting("providers", &cfg).unwrap();
    assert_ne!(nonce(&row(&store)["providers"][0]), nonce(&rows[0]));
    for file in ["app.sqlite", "app.sqlite-wal"] {
        let bytes = fs::read(dir.0.join(file)).unwrap();
        for pattern in [b"sample-secret-".as_slice(), key.as_slice()] {
            assert!(!bytes.windows(pattern.len()).any(|window| window == pattern));
        }
    }
    drop(store);
    let reopened = dir.store();
    assert_eq!(read(&reopened), cfg);
    let mut imported = cfg;
    imported["providers"][1]["apiKey"] = json!("replacement");
    imported["providers"][0]["apiKey"] = json!("");
    reopened.set_setting("providers", &imported).unwrap();
    assert_eq!(read(&reopened), imported);
    assert!(row(&reopened)["providers"][0].get(SEALED).is_none());
}

#[test]
fn database_restored_without_device_key_retains_metadata_and_unavailable_packets() {
    let original = Sandbox::new();
    let phone = Sandbox::new();
    let source = original.in_memory();
    source.set_setting("providers", &config()).unwrap();
    let packet = row(&source);
    let store = phone.in_memory();
    put_raw(&store, &packet);
    let mut expected = config();
    expected["providers"][0]["apiKey"] = json!("");
    expected["providers"][1]["apiKey"] = json!("");
    assert_eq!(read(&store), expected);
    expected["activeProviderId"] = json!("wbk-account-b");
    store.set_setting("providers", &expected).unwrap();
    assert_eq!(row(&store)["providers"], packet["providers"]);
    assert!(!phone.key().exists());
    expected["providers"][1]["apiKey"] = json!("new-device-secret");
    store.set_setting("providers", &expected).unwrap();
    assert_eq!(read(&store), expected);
    assert_eq!(row(&store)["providers"][0], packet["providers"][0]);
    assert!(!row(&store).to_string().contains("new-device-secret"));
}

#[test]
fn changing_identity_or_sealed_packet_never_releases_the_key_or_uses_injected_plaintext() {
    let dir = Sandbox::new();
    let store = dir.in_memory();
    store.set_setting("providers", &config()).unwrap();
    let saved = row(&store);
    for (field, change) in [
        ("id", json!("other")),
        ("baseUrl", json!("https://another.example.test")),
        ("apiProtocol", json!("anthropic")),
        (SEALED, saved["providers"][1][SEALED].clone()),
        (SEALED, json!("v1.AA==")),
        (SEALED, json!("v2.invalid")),
        (SEALED, Value::Null),
    ] {
        let mut changed = saved.clone();
        changed["providers"][0][field] = change;
        changed["providers"][0]["apiKey"] = json!("do-not-use");
        put_raw(&store, &changed);
        let result = read(&store);
        assert_eq!(result["providers"][0]["apiKey"], "");
        assert!(result["providers"][0].get(SEALED).is_none());
        assert_eq!(result["providers"][1], config()["providers"][1]);
    }
}

#[test]
fn legacy_rows_and_unrelated_settings_are_untouched_until_provider_save() {
    let dir = Sandbox::new();
    let store = dir.in_memory();
    let cfg = config();
    put_raw(&store, &cfg);
    assert_eq!(read(&store), cfg);
    store
        .set_setting("provider.model", &json!("new-model"))
        .unwrap();
    assert_eq!(
        store.get_setting("provider.model").unwrap(),
        Some(json!("new-model"))
    );
    assert_eq!(row(&store), cfg);
    assert!(!dir.key().exists());
    store.set_setting("providers", &cfg).unwrap();
    assert!(!row(&store).to_string().contains("sample-secret"));
}

#[test]
fn raw_settings_cannot_bypass_protection_or_replace_a_good_row() {
    let dir = Sandbox::new();
    let store = dir.in_memory();
    store.set_setting("providers", &config()).unwrap();
    let before = row(&store);
    for invalid in [
        json!({"providers":[], "apiKey":"unexpected"}),
        json!({"providers":[{"id":"a", "apiKey":{"value":"unexpected"}}]}),
        json!({"providers":[{"id":"a", "extra":{"api_key":"unexpected"}}]}),
        json!({"providers":[{"id":"a", "_worldbaseApiKey":"unexpected"}]}),
    ] {
        assert!(store.set_setting("providers", &invalid).is_err());
        assert_eq!(row(&store), before);
    }
}

#[test]
fn damaged_key_is_never_replaced_and_errors_do_not_expose_credentials_or_paths() {
    let dir = Sandbox::new();
    let store = dir.in_memory();
    store.set_setting("providers", &config()).unwrap();
    let saved = row(&store);
    fs::write(dir.key(), b"truncated").unwrap();
    let mut restored = read(&store);
    assert_eq!(restored["providers"][0]["apiKey"], "");
    restored["activeProviderId"] = json!("c");
    store.set_setting("providers", &restored).unwrap();
    assert_eq!(row(&store)["providers"], saved["providers"]);
    let err = store.set_setting("providers", &config()).unwrap_err();
    assert_eq!(format!("{err:#}"), "无法安全保存本机供应商配置。");
    assert_eq!(fs::read(dir.key()).unwrap(), b"truncated");
    assert_eq!(row(&store)["providers"], saved["providers"]);
}

#[test]
fn refuse_unsafe_directories_and_key_files_without_rewriting_them() {
    let dir = Sandbox::new();
    let store = dir.in_memory();
    let elsewhere = Sandbox::new();
    let groups = dir.0.join("online-groups");
    symlink(&elsewhere.0, &groups).unwrap();
    assert!(store.set_setting("providers", &config()).is_err());
    assert!(!elsewhere.0.join("connect").exists());
    fs::remove_file(&groups).unwrap();
    fs::create_dir(&groups).unwrap();
    fs::set_permissions(&groups, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(store.set_setting("providers", &config()).is_err());
    fs::set_permissions(&groups, fs::Permissions::from_mode(0o700)).unwrap();
    fs::create_dir(groups.join("connect")).unwrap();
    DirBuilder::new()
        .mode(0o700)
        .create(groups.join("connect").join(KEY_DIR))
        .unwrap();
    let other = elsewhere.0.join("other");
    fs::write(&other, [9; 32]).unwrap();
    fs::set_permissions(&other, fs::Permissions::from_mode(0o600)).unwrap();
    symlink(&other, dir.key()).unwrap();
    assert!(store.set_setting("providers", &config()).is_err());
    fs::remove_file(dir.key()).unwrap();
    fs::write(dir.key(), [8; 32]).unwrap();
    fs::set_permissions(dir.key(), fs::Permissions::from_mode(0o644)).unwrap();
    assert!(store.set_setting("providers", &config()).is_err());
    assert_eq!(fs::read(dir.key()).unwrap(), [8; 32]);
    assert_eq!(fs::read(other).unwrap(), [9; 32]);
    assert!(store.get_setting("providers").unwrap().is_none());
}
