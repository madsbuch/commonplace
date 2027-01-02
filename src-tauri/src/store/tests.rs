//! Every request the frontend makes, sent as it sends them (JSON), against a
//! migrated database: each runs, and answers as the frontend reads it.

use super::{run, Request};
use crate::test_db::{migrated_db, Scratch};
use serde_json::{json, Value};

fn ask(c: &mut crate::db::Conn, request: Value) -> (Value, Vec<String>) {
    let what = request.to_string();
    let r: Request = serde_json::from_value(request).unwrap_or_else(|e| panic!("{what}: {e}"));
    let answer = run(c, r).unwrap_or_else(|e| panic!("{what}: {e}"));
    (answer.value, answer.changed)
}

fn block(id: &str, type_: &str, parent: Option<&str>, position: &str, props: &str, content: &str) -> Value {
    json!({ "id": id, "type": type_, "parentId": parent, "position": position, "props": props, "content": content })
}

#[tokio::test]
async fn the_book_reads_and_writes_as_the_frontend_asks() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let at = "2026-12-01T10:00:00.000Z";
    let (_, changed) = ask(c, json!({ "op": "upsert_block", "block": block("blk_p", "page", None, "a0", r#"{"title":"Home"}"#, "[]"), "at": at }));
    assert_eq!(changed, ["blocks"], "a write says what it changed");
    ask(c, json!({ "op": "upsert_block", "block": block("blk_a", "paragraph", Some("blk_p"), "a0", "{}", r#"[{"type":"libraryLink","attrs":{"id":"lib_1"}}]"#), "at": at }));
    ask(c, json!({ "op": "upsert_block", "block": block("blk_b", "paragraph", Some("blk_a"), "a0", "{}", r#"[{"type":"text","text":"nested words"}]"#), "at": at }));
    ask(c, json!({ "op": "upsert_block", "block": block("blk_q", "page", Some("blk_p"), "a1", "{}", "[]"), "at": at }));
    ask(c, json!({ "op": "add_revision", "revision": {
        "id": "rev_1", "blockId": "blk_a", "pageId": "blk_p", "type": "paragraph", "parentId": "blk_p",
        "position": "a0", "props": "{}", "content": "[]", "deleted": 0, "createdAt": at } }));

    let (skeleton, _) = ask(c, json!({ "op": "skeleton" }));
    let page = skeleton.as_array().unwrap().iter().find(|b| b["id"] == "blk_p").unwrap();
    assert_eq!(page["title"], "Home");
    assert_eq!(page["type"], "page");
    assert!(skeleton.as_array().unwrap().iter().any(|b| b["id"] == "blk_a" && b["title"].is_null()));

    let (rows, changed) = ask(c, json!({ "op": "page_rows", "pageId": "blk_p" }));
    assert!(changed.is_empty(), "a read changes nothing");
    let mut ids: Vec<&str> = rows.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect();
    ids.sort();
    assert_eq!(ids, ["blk_a", "blk_b", "blk_p", "blk_q"], "the page, its blocks, its subpage's row but not into it");
    assert!(rows[0]["deleted_at"].is_null() && rows[0]["parent_id"].is_string() || rows[0]["parent_id"].is_null());

    assert_eq!(ask(c, json!({ "op": "page_of_block", "blockId": "blk_b" })).0, "blk_p");
    assert_eq!(ask(c, json!({ "op": "nested_blocks", "id": "blk_a" })).0.as_array().unwrap().len(), 1);
    assert_eq!(ask(c, json!({ "op": "block", "id": "nope" })).0, Value::Null);
    assert_eq!(ask(c, json!({ "op": "page_titles" })).0.as_array().unwrap().len(), 2);
    let (links, _) = ask(c, json!({ "op": "linking_blocks", "like": "%lib\\_1%" }));
    assert_eq!(links, json!([{ "id": "blk_a", "props": "{}", "content": r#"[{"type":"libraryLink","attrs":{"id":"lib_1"}}]"#, "page_id": "blk_p", "dead": 0 }]));
    // Spec: QUOTE-3
    // A library link in a quote's attribution (stored in props) is found too.
    let attr_props = r#"{"attribution":[{"props":{"itemId":"lib_2"},"type":"libraryLink"}]}"#;
    ask(c, json!({ "op": "upsert_block", "block": block("blk_quote", "quote", Some("blk_p"), "a2", attr_props, r#"[{"type":"text","text":"quoted"}]"#), "at": at }));
    let (quote_links, _) = ask(c, json!({ "op": "linking_blocks", "like": "%lib\\_2%" }));
    assert_eq!(quote_links, json!([{ "id": "blk_quote", "props": attr_props, "content": r#"[{"type":"text","text":"quoted"}]"#, "page_id": "blk_p", "dead": 0 }]));
    ask(c, json!({ "op": "mark_deleted", "id": "blk_quote", "at": at }));
    assert_eq!(ask(c, json!({ "op": "pages_matching", "like": "%Ho%", "limit": 8 })).0.as_array().unwrap().len(), 1);
    assert_eq!(ask(c, json!({ "op": "pages_matching", "like": "%%", "limit": 8 })).0.as_array().unwrap().len(), 2, "untitled pages match an empty query");
    assert_eq!(ask(c, json!({ "op": "blocks_matching", "like": "%nested%", "limit": 8 })).0[0]["id"], "blk_b");
    assert_eq!(ask(c, json!({ "op": "children", "parentId": null })).0, json!([{ "id": "blk_p", "position": "a0" }]));
    assert_eq!(ask(c, json!({ "op": "children", "parentId": "blk_p" })).0.as_array().unwrap().len(), 2);
    ask(c, json!({ "op": "set_props", "id": "blk_q", "props": r#"{"title":"Sub"}"#, "at": at }));
    ask(c, json!({ "op": "move_block", "id": "blk_q", "parentId": null, "position": "a1", "at": at }));
    assert_eq!(ask(c, json!({ "op": "children", "parentId": null })).0.as_array().unwrap().len(), 2);
    let (revisions, _) = ask(c, json!({ "op": "page_revisions", "pageId": "blk_p" }));
    assert_eq!(revisions[0]["block_id"], "blk_a");
    assert_eq!(revisions[0]["type"], "paragraph");
    ask(c, json!({ "op": "mark_deleted", "id": "blk_b", "at": at }));
    assert_eq!(ask(c, json!({ "op": "block", "id": "blk_b" })).0["deleted_at"], at);
    let (_, changed) = ask(c, json!({ "op": "mark_deleted", "id": "blk_b", "at": at }));
    assert!(changed.is_empty(), "a write that changes nothing wakes nobody");
}

#[tokio::test]
async fn the_library_people_recordings_and_threads() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let at = "2026-12-01T10:00:00.000Z";
    let item = |id: &str, title: &str, year: Option<i64>| {
        json!({ "op": "add_item", "item": { "id": id, "kind": "paper", "title": title, "authors": "", "year": year, "filename": "x.pdf",
            "fileSize": 10, "pages": 3, "toc": "[]", "arxivId": if id == "lib_1" { json!("1706.03762") } else { Value::Null }, "addedAt": at, "updatedAt": at } })
    };
    ask(c, item("lib_1", "Attention", Some(2017)));
    ask(c, item("lib_2", "Older", None));
    assert_eq!(ask(c, json!({ "op": "items" })).0.as_array().unwrap().len(), 2);
    assert_eq!(ask(c, json!({ "op": "search_items", "like": "%Att%", "limit": 5 })).0[0]["arxiv_id"], "1706.03762");
    assert_eq!(ask(c, json!({ "op": "item", "id": "lib_1" })).0["file_size"], 10);
    assert_eq!(ask(c, json!({ "op": "has_file", "itemId": "lib_1" })).0, false);
    ask(c, json!({ "op": "save_html", "itemId": "lib_1", "html": "<p>hi</p>", "sourceUrl": "https://a.example/x", "at": at }));
    assert_eq!(ask(c, json!({ "op": "has_html", "itemId": "lib_1" })).0, true);
    assert_eq!(ask(c, json!({ "op": "html", "itemId": "lib_1" })).0, "<p>hi</p>");
    assert_eq!(ask(c, json!({ "op": "item_by_arxiv", "arxivId": "1706.03762" })).0, "lib_1");
    assert_eq!(ask(c, json!({ "op": "item_by_source", "address": "https://a.example/x" })).0, "lib_1");
    ask(c, json!({ "op": "update_item", "id": "lib_2", "details": { "kind": "book", "title": "Old", "authors": "A", "year": 1999 }, "at": at }));
    ask(c, json!({ "op": "set_toc", "id": "lib_2", "toc": "[1]" }));
    let (_, toc_changed) = ask(c, json!({ "op": "update_toc", "id": "lib_2", "toc": "[{\"title\":\"Intro\",\"page\":1,\"children\":[]}]", "at": "2026-12-02T10:00:00.000Z" }));
    assert!(toc_changed.contains(&"library_items".to_string()));
    assert_eq!(ask(c, json!({ "op": "item", "id": "lib_2" })).0["toc"], "[{\"title\":\"Intro\",\"page\":1,\"children\":[]}]");
    assert_eq!(ask(c, json!({ "op": "item", "id": "lib_2" })).0["updated_at"], "2026-12-02T10:00:00.000Z");
    ask(c, json!({ "op": "retitle", "id": "lib_2", "title": "New", "was": "Old", "at": at }));
    assert_eq!(ask(c, json!({ "op": "item_lines", "ids": ["lib_1", "lib_2"] })).0, json!([
        { "id": "lib_1", "title": "Attention", "year": 2017, "kind": "paper" },
        { "id": "lib_2", "title": "New", "year": 1999, "kind": "book" },
    ]));

    ask(c, json!({ "op": "add_person", "id": "person_1", "name": "Ada", "at": at }));
    ask(c, json!({ "op": "add_person", "id": "person_2", "name": "A. Lovelace", "at": at }));
    ask(c, json!({ "op": "add_institution", "id": "institution_1", "name": "Uni", "at": at }));
    ask(c, json!({ "op": "add_authorship", "id": "authorship_1", "itemId": "lib_1", "personId": "person_1", "position": 0, "at": at }));
    ask(c, json!({ "op": "add_affiliation", "id": "affiliation_1", "authorshipId": "authorship_1", "institutionId": "institution_1" }));
    assert_eq!(ask(c, json!({ "op": "last_position", "itemId": "lib_1" })).0, 0);
    assert_eq!(ask(c, json!({ "op": "last_position", "itemId": "lib_2" })).0, Value::Null);
    assert_eq!(ask(c, json!({ "op": "authorships_of", "itemIds": ["lib_1"] })).0[0]["person_id"], "person_1");
    assert_eq!(ask(c, json!({ "op": "affiliations_of", "authorshipIds": ["authorship_1"] })).0[0]["institution_id"], "institution_1");
    assert_eq!(ask(c, json!({ "op": "items_of_people", "personIds": ["person_1"] })).0, json!(["lib_1"]));
    assert_eq!(ask(c, json!({ "op": "items_of_institutions", "institutionIds": ["institution_1"] })).0, json!(["lib_1"]));
    assert_eq!(ask(c, json!({ "op": "people_counts" })).0, json!([{ "person_id": "person_1", "n": 1 }]));
    assert_eq!(ask(c, json!({ "op": "institution_counts" })).0, json!([{ "institution_id": "institution_1", "n": 1 }]));
    ask(c, json!({ "op": "rename_person", "id": "person_1", "name": "Ada L.", "at": at }));
    ask(c, json!({ "op": "rename_institution", "id": "institution_1", "name": "University", "at": at }));
    ask(c, json!({ "op": "merge_person", "id": "person_2", "into": "person_1", "at": at }));
    ask(c, json!({ "op": "merge_institution", "id": "institution_1", "into": "institution_1", "at": at }));
    assert_eq!(ask(c, json!({ "op": "people" })).0[1], json!({ "id": "person_2", "name": "A. Lovelace", "merged_into": "person_1" }));
    assert_eq!(ask(c, json!({ "op": "institutions" })).0[0]["name"], "University");
    ask(c, json!({ "op": "set_authors_line", "id": "lib_1", "line": "Ada L." }));
    ask(c, json!({ "op": "remove_affiliation", "id": "affiliation_1" }));
    ask(c, json!({ "op": "remove_authorship", "id": "authorship_1" }));
    ask(c, json!({ "op": "remove_authorships", "itemId": "lib_1" }));

    let recording = json!({ "id": "rec_1", "kind": "verbatim", "title": "Attention", "items": "[\"lib_1\"]", "minutes": null,
        "voice": "Charon", "speechModel": "m", "device": "dev", "at": at });
    ask(c, json!({ "op": "add_recording", "recording": recording.clone() }));
    ask(c, json!({ "op": "add_recording", "recording": recording }));
    assert_eq!(ask(c, json!({ "op": "recordings" })).0.as_array().unwrap().len(), 1, "a recording is started once");
    assert_eq!(ask(c, json!({ "op": "recording", "id": "rec_1" })).0["status"], "writing");
    ask(c, json!({ "op": "recording_writing", "id": "rec_1", "at": at }));
    ask(c, json!({ "op": "set_provenance", "id": "rec_1", "provenance": "{}" }));
    ask(c, json!({ "op": "set_recording_title", "id": "rec_1", "title": "T" }));
    ask(c, json!({ "op": "set_script", "id": "rec_1", "script": "{\"chapters\":[]}", "at": at }));
    ask(c, json!({ "op": "revoice", "id": "rec_1", "voice": "Kore", "speechModel": "m", "at": at }));
    ask(c, json!({ "op": "recording_failed", "id": "rec_1", "error": "no", "at": at }));
    assert_eq!(ask(c, json!({ "op": "recording", "id": "rec_1" })).0["error"], "no");
    assert_eq!(ask(c, json!({ "op": "has_recording_file", "id": "rec_1" })).0, false);
    assert_eq!(ask(c, json!({ "op": "pieces", "id": "rec_1" })).0, json!([]));
    ask(c, json!({ "op": "save_listening", "id": "rec_1", "position": 1.5, "piece": null, "at": at }));
    assert_eq!(ask(c, json!({ "op": "listening", "id": "rec_1" })).0, json!({ "position": 1.5, "piece": null }));
    // Spec: AUD-22
    // Each chapter as long as its text, made as far as its passages are; a chunk not written counts by its source.
    let script = json!({ "chapters": [
        { "title": "One", "chunks": [{ "passages": ["abcd", "efgh"] }] },
        { "title": "Two", "chunks": [{ "passages": ["ab"] }, { "source": "abcdef", "passages": null }] },
        { "title": "Three", "paragraphs": ["xyz"] },
    ] });
    ask(c, json!({ "op": "set_script", "id": "rec_1", "script": script.to_string(), "at": at }));
    {
        use crate::schema::recording_pieces;
        use diesel::prelude::*;
        for (id, chapter, chunk, passage) in [("rec_1.0.0.0", 0, 0, 0), ("rec_1.0.0.1", 0, 0, 1), ("rec_1.1.0.0", 1, 0, 0), ("rec_1.-1.0.0", -1, 0, 0)] {
            diesel::insert_into(recording_pieces::table)
                .values((
                    recording_pieces::id.eq(id),
                    recording_pieces::recording_id.eq("rec_1"),
                    recording_pieces::chapter.eq(chapter),
                    recording_pieces::chunk.eq(chunk),
                    recording_pieces::passage.eq(passage),
                    recording_pieces::seconds.eq(1.0),
                    recording_pieces::data.eq(b"x".to_vec()),
                    recording_pieces::created_at.eq(at),
                ))
                .execute(c)
                .unwrap();
        }
    }
    assert_eq!(
        ask(c, json!({ "op": "recordings_made" })).0,
        json!([{ "recording_id": "rec_1", "chapters": [
            { "title": "One", "length": 8.0, "made": 1.0 },
            { "title": "Two", "length": 8.0, "made": 0.25 },
            { "title": "Three", "length": 3.0, "made": 0.0 },
        ] }])
    );
    ask(c, json!({ "op": "remove_recording", "id": "rec_1" }));
    assert_eq!(ask(c, json!({ "op": "listening", "id": "rec_1" })).0, Value::Null);
    // Spec: LIB-41
    assert_eq!(ask(c, json!({ "op": "item", "id": "lib_2" })).0["teaser"], Value::Null, "not taken yet");
    let (_, changed) = ask(c, json!({ "op": "set_teaser", "id": "lib_2", "teaser": "We read old things." }));
    assert!(changed.contains(&"library_items".to_string()));
    assert_eq!(ask(c, json!({ "op": "items" })).0[0]["teaser"], "We read old things.");

    let thread = json!({ "itemId": "lib_1", "site": "hn", "storyId": "1", "url": null, "siteTitle": "Story", "score": 3, "commentCount": 1, "checkedAt": at });
    let comment = json!({ "id": "lib_1.2", "itemId": "lib_1", "sourceId": "2", "parentId": "lib_1.1", "rank": 0, "author": "pg",
        "postedAt": at, "text": "hi", "gone": null, "goneAt": null, "firstSeenAt": at, "updatedAt": at });
    ask(c, json!({ "op": "add_texts", "rows": [{ "id": "lib_1.2.ab", "commentId": "lib_1.2", "itemId": "lib_1", "text": "hi", "seenAt": at }] }));
    ask(c, json!({ "op": "add_texts", "rows": [{ "id": "lib_1.2.ab", "commentId": "lib_1.2", "itemId": "lib_1", "text": "hi", "seenAt": at }] }));
    ask(c, json!({ "op": "put_comments", "rows": [comment.clone(), comment] }));
    ask(c, json!({ "op": "put_thread", "thread": thread.clone() }));
    ask(c, json!({ "op": "put_thread", "thread": thread }));
    assert_eq!(ask(c, json!({ "op": "thread", "itemId": "lib_1" })).0["site_title"], "Story");
    assert_eq!(ask(c, json!({ "op": "comments", "itemId": "lib_1" })).0[0]["first_seen_at"], at);
    assert_eq!(ask(c, json!({ "op": "texts", "itemId": "lib_1" })).0, json!([{ "comment_id": "lib_1.2", "text": "hi", "seen_at": at }]));
    assert_eq!(ask(c, json!({ "op": "find_thread", "site": "hn", "storyId": "1" })).0, "lib_1");
    // Spec: LIB-8
    // The EPUB it was added from goes with it.
    {
        use crate::schema::library_epubs;
        use diesel::prelude::*;
        diesel::insert_into(library_epubs::table)
            .values((library_epubs::item_id.eq("lib_1"), library_epubs::data.eq(b"PK".to_vec())))
            .execute(c)
            .unwrap();
    }
    let (_, changed) = ask(c, json!({ "op": "remove_item", "id": "lib_1" }));
    for t in ["library_items", "library_html", "library_epubs", "threads", "thread_comments", "thread_comment_versions"] {
        assert!(changed.iter().any(|c| c == t), "{t} in {changed:?}");
    }
}

#[tokio::test]
async fn settings_the_ledger_diagnostics_chats_memory_and_lean() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let at = "2026-12-01T10:00:00.000Z";
    for device in [false, true] {
        assert_eq!(ask(c, json!({ "op": "setting", "key": "k", "device": device })).0, Value::Null);
        ask(c, json!({ "op": "set_setting", "key": "k", "value": "1", "device": device }));
        ask(c, json!({ "op": "set_setting", "key": "k", "value": "2", "device": device }));
        assert_eq!(ask(c, json!({ "op": "setting", "key": "k", "device": device })).0, "2");
        ask(c, json!({ "op": "delete_setting", "key": "k", "device": device }));
    }
    let (_, changed) = ask(c, json!({ "op": "set_setting", "key": "d", "value": "1", "device": true }));
    assert!(changed.is_empty(), "this device's settings don't sync");

    ask(c, json!({ "op": "add_usage", "usage": { "id": "ai_usage_1", "feature": "assistant", "model": "m", "promptTokens": 10, "completionTokens": 2, "cost": 0.5, "createdAt": at } }));
    let (days, _) = ask(c, json!({ "op": "usage_by_day" }));
    assert_eq!(days[0]["requests"], 1);
    assert_eq!(days[0]["promptTokens"], 10);
    assert_eq!(days[0]["costUsd"], 0.5);

    ask(c, json!({ "op": "add_diagnostics", "entries": [
        { "at": 1, "level": "error", "source": "app", "message": "old", "details": null, "screen": null },
        { "at": 5, "level": "info", "source": "app", "message": "new", "details": "d", "screen": "/" },
    ] }));
    assert_eq!(ask(c, json!({ "op": "failures_since", "since": 0 })).0, 1);
    assert_eq!(ask(c, json!({ "op": "diagnostics", "failuresOnly": true, "limit": 10 })).0.as_array().unwrap().len(), 1);
    ask(c, json!({ "op": "trim_diagnostics", "before": 2, "most": 10 }));
    let (left, _) = ask(c, json!({ "op": "diagnostics", "failuresOnly": false, "limit": 10 }));
    assert_eq!(left.as_array().unwrap().len(), 1);
    assert_eq!(left[0]["message"], "new");
    ask(c, json!({ "op": "empty_diagnostics" }));

    ask(c, json!({ "op": "add_chat", "id": "chat_1", "title": "New chat", "at": at }));
    ask(c, json!({ "op": "save_chat", "id": "chat_1", "title": "Hi", "messages": "[{}]", "at": at }));
    assert_eq!(ask(c, json!({ "op": "chats" })).0, json!([{ "id": "chat_1", "title": "Hi", "updated_at": at }]));
    assert_eq!(ask(c, json!({ "op": "chat", "id": "chat_1" })).0["messages"], "[{}]");
    assert_eq!(ask(c, json!({ "op": "chat_version", "id": "chat_1" })).0["mine"], true, "this device wrote it");
    ask(c, json!({ "op": "delete_chat", "id": "chat_1" }));

    ask(c, json!({ "op": "add_memory", "id": "assistant_memory_1", "kind": "note", "text": "x", "at": at }));
    ask(c, json!({ "op": "update_memory", "id": "assistant_memory_1", "kind": "focus", "text": "y", "at": at }));
    assert_eq!(ask(c, json!({ "op": "memory" })).0[0]["kind"], "focus");
    assert_eq!(ask(c, json!({ "op": "delete_memory", "id": "assistant_memory_1" })).0, true);
    assert_eq!(ask(c, json!({ "op": "delete_memory", "id": "assistant_memory_1" })).0, false);

    ask(c, json!({ "op": "upsert_block", "block": block("blk_l", "lean", None, "a0", r#"{"name":"Peano"}"#, r#""theorem t : True := trivial""#), "at": at }));
    assert_eq!(ask(c, json!({ "op": "lean_blocks" })).0, json!([{ "id": "blk_l", "name": "Peano", "source": "theorem t : True := trivial" }]));
    assert_eq!(ask(c, json!({ "op": "lean_check", "blockId": "blk_l" })).0, Value::Null);
}

// Spec: SRCH-1, SRCH-2, SRCH-3, SRCH-4, SRCH-5
#[tokio::test]
async fn library_full_text_and_vector_search() {
    use base64::Engine as _;
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let at = "2026-12-01T10:00:00.000Z";

    ask(c, json!({ "op": "add_item", "item": { "id": "lib_pdf", "kind": "paper", "title": "On Computable Numbers", "authors": "Alan Turing", "year": 1936, "filename": "turing.pdf", "fileSize": 100, "pages": 2, "toc": "[]", "arxivId": null, "addedAt": at, "updatedAt": at } }));
    let (_, changed) = ask(c, json!({ "op": "save_library_text", "itemId": "lib_pdf", "pages": r#"["Introduction to machines.","The Entscheidungsproblem is unsolvable."]"#, "at": at }));
    assert!(changed.contains(&"library_text".to_string()));
    assert_eq!(ask(c, json!({ "op": "library_text", "itemId": "lib_pdf" })).0, r#"["Introduction to machines.","The Entscheidungsproblem is unsolvable."]"#);

    let (hits, _) = ask(c, json!({ "op": "search_library_fts", "query": "Entscheidungsproblem", "kind": null, "limit": 10 }));
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert_eq!(hits[0]["itemId"], "lib_pdf");
    assert_eq!(hits[0]["loc"], "page:2");
    assert_eq!(hits[0]["label"], "p. 2");
    assert!(hits[0]["snippet"].as_str().unwrap().contains('\u{0001}'));

    // HTML section search.
    ask(c, json!({ "op": "add_item", "item": { "id": "lib_html", "kind": "post", "title": "Compilers", "authors": "Grace Hopper", "year": 2024, "filename": "https://example.com/compilers", "fileSize": 0, "pages": null, "toc": "[]", "arxivId": null, "addedAt": at, "updatedAt": at } }));
    ask(c, json!({ "op": "save_html", "itemId": "lib_html", "html": "<section id=\"s-opt\"><h2>Optimization</h2><p>Register allocation uses graph coloring.</p></section>", "sourceUrl": "https://example.com/compilers", "at": at }));
    let (html_hits, _) = ask(c, json!({ "op": "search_library_fts", "query": "graph coloring", "kind": "post", "limit": 10 }));
    assert_eq!(html_hits.as_array().unwrap().len(), 1);
    assert_eq!(html_hits[0]["itemId"], "lib_html");
    assert_eq!(html_hits[0]["loc"], "sec:s-opt");
    assert_eq!(html_hits[0]["label"], "Optimization");

    // Quantized int8 vector search: 2-dim vectors [1, 0] for lib_pdf and [0, 1] for lib_html.
    let pack = |v0: i8, v1: i8| -> String {
        let mut buf = Vec::with_capacity(6);
        buf.extend_from_slice(&(1.0f32 / 127.0).to_le_bytes());
        buf.push(v0 as u8);
        buf.push(v1 as u8);
        base64::engine::general_purpose::STANDARD.encode(&buf)
    };
    let (_, emb_changed) = ask(c, json!({ "op": "save_library_embeddings", "args": { "itemId": "lib_pdf", "model": "test-m", "contentHash": "h1", "dims": 2, "chunks": r#"[{"loc":"page:2","label":"p. 2","excerpt":"unsolvable"}]"#, "vectorsB64": pack(127, 0), "at": at } }));
    assert!(emb_changed.contains(&"library_embeddings".to_string()));
    ask(c, json!({ "op": "save_library_embeddings", "args": { "itemId": "lib_html", "model": "test-m", "contentHash": "h2", "dims": 2, "chunks": r#"[{"loc":"sec:s-opt","label":"Optimization","excerpt":"coloring"}]"#, "vectorsB64": pack(0, 127), "at": at } }));

    let (vhits, _) = ask(c, json!({ "op": "search_library_vectors", "model": "test-m", "query": [0.95, 0.05], "kind": null, "limit": 5 }));
    assert_eq!(vhits[0]["itemId"], "lib_pdf");
    assert_eq!(vhits[0]["loc"], "page:2");

    let (cov, _) = ask(c, json!({ "op": "library_search_coverage", "model": "test-m" }));
    assert_eq!(cov["totalItems"], 2);
    assert_eq!(cov["pdfTextItems"], 1);
    assert_eq!(cov["embeddedItems"], 2);

    ask(c, json!({ "op": "remove_item", "id": "lib_pdf" }));
    let (after, _) = ask(c, json!({ "op": "search_library_fts", "query": "Entscheidungsproblem", "kind": null, "limit": 10 }));
    assert!(after.as_array().unwrap().is_empty());
}

#[tokio::test]
async fn concurrent_chat_save_and_usage_writes_never_lock_deadlock() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let at = "2026-12-12T16:00:00.000Z";
    db.run(move |c| {
        let r: Request = serde_json::from_value(json!({ "op": "add_chat", "id": "chat_busy", "title": "Chat", "at": at })).unwrap();
        run(c, r).map(|_| ())
    })
    .await
    .unwrap();

    // Exercises the exact collision between `save_chat`, `add_usage`, and
    // concurrent reads across the connection pool that previously deadlocked
    // on DEFERRED read->write lock upgrades.
    let mut handles = Vec::new();
    for i in 0..24 {
        let pool = db.clone();
        handles.push(tokio::spawn(async move {
            let req = match i % 3 {
                0 => json!({
                    "op": "save_chat",
                    "id": "chat_busy",
                    "title": format!("Chat {i}"),
                    "messages": format!("[{{\"role\":\"user\",\"content\":\"turn {i}\"}}]"),
                    "at": at,
                }),
                1 => json!({
                    "op": "add_usage",
                    "usage": {
                        "id": format!("ai_usage_{i}"),
                        "feature": "assistant",
                        "model": "test/model",
                        "promptTokens": 100,
                        "completionTokens": 40,
                        "cost": 0.01,
                        "createdAt": at,
                    },
                }),
                _ => json!({ "op": "chat", "id": "chat_busy" }),
            };
            let r: Request = serde_json::from_value(req).unwrap();
            pool.run(move |c| run(c, r)).await
        }));
    }
    for h in handles {
        h.await.unwrap().expect("concurrent store op should wait rather than return database is locked");
    }
}

// Spec: HOME-4, HOME-5, HOME-6
#[tokio::test]
async fn the_start_page_reads_and_writes_as_the_frontend_asks() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let at = "2026-12-01T10:00:00.000Z";

    let (_, changed) = ask(c, json!({ "op": "pin", "id": "pin_a", "pageId": "blk_a", "position": "a0", "at": at }));
    assert_eq!(changed, ["pins"], "pins sync");
    ask(c, json!({ "op": "pin", "id": "pin_b", "pageId": "blk_b", "position": "a1", "at": at }));
    ask(c, json!({ "op": "pin", "id": "pin_a", "pageId": "blk_a", "position": "a5", "at": at }));
    let (pins, _) = ask(c, json!({ "op": "pins" }));
    let order: Vec<&str> = pins.as_array().unwrap().iter().map(|p| p["page_id"].as_str().unwrap()).collect();
    assert_eq!(order, ["blk_a", "blk_b"], "pinning again keeps the pin as it was");
    ask(c, json!({ "op": "move_pin", "id": "pin_a", "position": "a2" }));
    let (pins, _) = ask(c, json!({ "op": "pins" }));
    assert_eq!(pins[0]["page_id"], "blk_b", "moved after the other");
    ask(c, json!({ "op": "unpin", "id": "pin_b" }));
    assert_eq!(ask(c, json!({ "op": "pins" })).0.as_array().unwrap().len(), 1);

    let revision = |id: &str, block: &str, page: Option<&str>, created: &str| {
        json!({ "op": "add_revision", "revision": {
            "id": id, "blockId": block, "pageId": page, "type": "paragraph", "parentId": page,
            "position": "a0", "props": "{}", "content": "[]", "deleted": 0, "createdAt": created } })
    };
    ask(c, revision("rev_1", "blk_x", Some("blk_a"), "2026-12-01T10:00:00.000Z"));
    ask(c, revision("rev_2", "blk_x", Some("blk_a"), "2026-12-01T10:05:00.000Z"));
    ask(c, revision("rev_3", "blk_y", Some("blk_a"), "2026-12-01T10:06:00.000Z"));
    ask(c, revision("rev_4", "blk_x", Some("blk_a"), "2026-12-03T09:00:00.000Z"));
    ask(c, revision("rev_5", "blk_b", None, "2026-12-04T09:00:00.000Z"));

    let (days, _) = ask(c, json!({ "op": "contributions" }));
    let days = days.as_array().unwrap();
    let total: i64 = days.iter().map(|d| d["count"].as_i64().unwrap()).sum();
    assert_eq!(total, 4, "a block counts once a day, however often it's saved");
    assert!(days.iter().all(|d| d["day"].as_str().is_some_and(|s| s.len() == 10)));

    let (changed_at, _) = ask(c, json!({ "op": "pages_changed", "pageIds": ["blk_a", "blk_b", "blk_none"] }));
    assert_eq!(
        changed_at,
        json!([
            { "page_id": "blk_a", "changed_at": "2026-12-03T09:00:00.000Z" },
            { "page_id": "blk_b", "changed_at": "2026-12-04T09:00:00.000Z" },
        ]),
        "a page's own revisions and its blocks'; one never changed is left out"
    );
}

// Spec: DRAW-2, DRAW-4, DRAW-5
#[tokio::test]
async fn a_drawing_keeps_its_strokes_and_erasing_marks_them() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let stroke = |id: &str, block: &str, at: &str| {
        json!({ "op": "add_stroke", "stroke": { "id": id, "blockId": block, "points": "[1,2,0.5,3,4,0.5]", "width": 6.0, "createdAt": at } })
    };
    let (_, changed) = ask(c, stroke("stroke_b", "blk_d", "2026-12-20T10:00:01.000Z"));
    assert_eq!(changed, ["drawing_strokes"], "strokes sync");
    ask(c, stroke("stroke_a", "blk_d", "2026-12-20T10:00:00.000Z"));
    ask(c, stroke("stroke_c", "blk_other", "2026-12-20T10:00:00.000Z"));
    ask(c, stroke("stroke_a", "blk_d", "2026-12-20T10:00:00.000Z"));
    let ids = |c: &mut crate::db::Conn| -> Vec<String> {
        let (rows, _) = ask(c, json!({ "op": "strokes", "blockId": "blk_d" }));
        rows.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_string()).collect()
    };
    assert_eq!(ids(c), ["stroke_a", "stroke_b"], "a drawing's own strokes, in the order drawn, each once");
    let (rows, _) = ask(c, json!({ "op": "strokes", "blockId": "blk_d" }));
    assert_eq!(rows[0]["points"], "[1,2,0.5,3,4,0.5]");
    assert_eq!(rows[0]["width"], 6.0);

    let (_, changed) = ask(c, json!({ "op": "erase_strokes", "ids": ["stroke_a"], "at": "2026-12-20T10:01:00.000Z" }));
    assert_eq!(changed, ["drawing_strokes"], "an erase syncs");
    assert_eq!(ids(c), ["stroke_b"], "erased strokes aren't drawn");
    ask(c, json!({ "op": "unerase_strokes", "ids": ["stroke_a"] }));
    assert_eq!(ids(c), ["stroke_a", "stroke_b"], "undoing the erase brings it back");
}

// Spec: LIB-47, HOME-9
#[tokio::test]
async fn passages_are_marked_noted_listed_and_cleared_as_the_frontend_asks() {
    let scratch = Scratch::new();
    let db = migrated_db(&scratch).await;
    let c = &mut *db.get().unwrap();
    let at = "2027-01-02T10:00:00.000Z";
    let later = "2027-01-02T11:00:00.000Z";
    ask(c, json!({ "op": "add_item", "item": { "id": "lib_m", "kind": "paper", "title": "SmolLM2", "authors": "", "year": 2025, "filename": "x.pdf",
        "fileSize": 10, "pages": 3, "toc": "[]", "arxivId": null, "addedAt": at, "updatedAt": at } }));
    let mark = |id: &str, exact: &str| {
        json!({ "op": "mark_passage", "mark": { "id": id, "itemId": "lib_m", "exact": exact, "prefix": "before ", "suffix": " after",
            "note": null, "createdAt": at, "updatedAt": at } })
    };

    let (_, changed) = ask(c, mark("mark_a", "overtraining"));
    assert_eq!(changed, ["library_marks"], "marks sync");
    ask(c, mark("mark_b", "data mixtures"));
    ask(c, mark("mark_a", "something else"));
    let (marks, _) = ask(c, json!({ "op": "library_marks", "itemId": "lib_m" }));
    assert_eq!(marks.as_array().unwrap().len(), 2);
    assert_eq!(marks[0]["exact"], "overtraining", "marking again keeps the mark as it was");
    assert_eq!(marks[0]["item_id"], "lib_m", "rows come keyed by column");

    let (_, changed) = ask(c, json!({ "op": "note_mark", "id": "mark_b", "note": "Compare with Phi", "at": later }));
    assert_eq!(changed, ["library_marks"]);
    let (_, changed) = ask(c, json!({ "op": "note_mark", "id": "mark_b", "note": "Compare with Phi", "at": later }));
    assert!(changed.is_empty(), "the same note again changes nothing");
    let (listed, _) = ask(c, json!({ "op": "marks_to_revisit" }));
    assert_eq!(listed[0]["id"], "mark_b", "the latest changed first");
    assert_eq!(listed[0]["note"], "Compare with Phi");
    assert_eq!(listed[0]["item_title"], "SmolLM2");

    ask(c, json!({ "op": "clear_mark", "id": "mark_a" }));
    assert_eq!(ask(c, json!({ "op": "library_marks", "itemId": "lib_m" })).0.as_array().unwrap().len(), 1);
    ask(c, json!({ "op": "remove_item", "id": "lib_m" }));
    assert_eq!(ask(c, json!({ "op": "marks_to_revisit" })).0.as_array().unwrap().len(), 0, "removing the item removes its marks");
}
