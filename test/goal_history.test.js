const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { __test } = require("../index.js");

const goalEnvelope = [
  '<codex_internal_context source="goal">',
  '  <objective>',
  '    Keep this exact user goal in the visible conversation body.',
  '  </objective>',
  '  <continuation>private runtime instructions</continuation>',
  '</codex_internal_context>',
].join("\n");

test("goal protocol envelope projects only its objective as a visible user turn", () => {
  const row = {
    type: "response_item",
    timestamp: "2026-08-18T14:29:00.858Z",
    payload: {
      type: "message",
      id: "goal-message-1",
      role: "user",
      content: [{ type: "input_text", text: goalEnvelope }],
      internal_chat_message_metadata_passthrough: { turn_id: "goal-turn-1" },
    },
  };

  assert.equal(
    __test.goalObjectiveFromInternalUserEnvelope(goalEnvelope),
    "Keep this exact user goal in the visible conversation body.",
  );
  assert.deepEqual(__test.historyMessageFromRolloutRow(row, "thread-1"), {
    ID: "goal-message-1",
    TurnID: "goal-turn-1",
    Role: "user",
    Type: "text",
    Phase: "",
    Content: "Keep this exact user goal in the visible conversation body.",
    Status: "",
    CreatedAt: "2026-08-18T14:29:00.858Z",
    UpdatedAt: "2026-08-18T14:29:00.858Z",
    Metadata: {},
  });
});

test("non-goal internal envelopes remain hidden", () => {
  const approvalEnvelope = '<codex_internal_context source="approval"><objective>never expose this</objective></codex_internal_context>';
  assert.equal(__test.goalObjectiveFromInternalUserEnvelope(approvalEnvelope), "");
  assert.equal(__test.historyMessageFromRolloutRow({
    type: "response_item",
    payload: {
      type: "message",
      id: "approval-message-1",
      role: "user",
      content: [{ type: "input_text", text: approvalEnvelope }],
    },
  }, "thread-1"), null);
});

test("active goal remains in the bounded body window without exposing its envelope", () => {
  const threadID = "11111111-1111-4111-8111-111111111111";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-goal-window-"));
  const rollout = path.join(dir, "rollout.jsonl");
  try {
    const rows = ["first", "latest"].flatMap((text, index) => [{
      type: "response_item",
      timestamp: `2026-08-18T14:2${index}:00.000Z`,
      payload: {
        type: "message", id: `user-${index}`, role: "user",
        content: [{ type: "input_text", text }],
      },
    }, {
      type: "response_item",
      timestamp: `2026-08-18T14:2${index}:01.000Z`,
      payload: {
        type: "message", id: `assistant-${index}`, role: "assistant",
        content: [{ type: "output_text", text: `reply-${index}` }],
      },
    }]);
    fs.writeFileSync(rollout, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    __test.rememberVisibleGoalBody(threadID, {
      status: "running",
      objective: "Keep this active objective in the normal conversation body.",
    });

    const turns = __test.historyTurnsFromTail(rollout, threadID, 1);
    assert.equal(turns.length, 2);
    assert.equal(turns[0].messages[0].Content, "latest");
    assert.equal(turns[1].messages[0].Role, "user");
    assert.equal(turns[1].messages[0].Content, "Keep this active objective in the normal conversation body.");
    assert.deepEqual(turns[1].messages[0].Metadata, { synthetic: "goal" });
  } finally {
    __test.rememberVisibleGoalBody(threadID, { status: "none" });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("projected active goal keeps retained assistant output in the same body turn", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-goal-output-"));
  try {
    const threadID = "22222222-2222-4222-8222-222222222222";
    assert.equal(__test.rememberVisibleGoalBodyFromForegroundRuntime(threadID, {
      current_thread_id: threadID,
      goal: { status: "running", objective: "Finish the migration." },
    }), true);
    const rollout = path.join(dir, `${threadID}.jsonl`);
    fs.writeFileSync(rollout, [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", id: "goal-reply", content: [{ type: "output_text", text: "Migration is running." }] },
      }),
    ].join("\n"));

    const turns = __test.historyTurnsFromTail(rollout, threadID, 5);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].messages[0].Content, "Finish the migration.");
    assert.ok(turns[0].messages.some((message) => message.Content === "Migration is running."));
  } finally {
    __test.rememberVisibleGoalBody("22222222-2222-4222-8222-222222222222", { status: "none" });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completed and cleared goal keeps its objective and final reply after active state disappears", () => {
  const threadID = "33333333-3333-4333-8333-333333333333";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-completed-goal-"));
  const rollout = path.join(dir, "rollout.jsonl");
  try {
    fs.writeFileSync(rollout, JSON.stringify({
      type: "response_item",
      timestamp: "2026-08-18T14:29:05.000Z",
      payload: {
        type: "message", role: "assistant", id: "completed-goal-reply", phase: "final_answer",
        content: [{ type: "output_text", text: "WIN-GOAL-OK" }],
      },
    }) + "\n");
    __test.rememberVisibleGoalBody(threadID, { status: "running", objective: "Finish the Windows goal." });
    const before = __test.historyTurnsFromTail(rollout, threadID, 5);
    for (const goal of [{ status: "complete" }, { status: "none", objective: "" }]) {
      __test.rememberVisibleGoalBodyFromForegroundRuntime(threadID, { current_thread_id: threadID, goal });
      const after = __test.historyTurnsFromTail(rollout, threadID, 5);
      assert.deepEqual(after, before);
      assert.equal(after[0].messages[0].Content, "Finish the Windows goal.");
      assert.equal(after[0].messages.at(-1).Content, "WIN-GOAL-OK");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("goal learned after history opens changes its fingerprint without a rollout write", () => {
  const threadID = "44444444-4444-4444-8444-444444444444";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-goal-fingerprint-"));
  const rollout = path.join(dir, "rollout.jsonl");
  try {
    fs.writeFileSync(rollout, "");
    const before = __test.historyBodyFingerprint(rollout, threadID);
    // A very short goal can already be absent from active state when the
    // successful goal.set response supplies the submitted user objective.
    __test.rememberVisibleGoalBody(threadID, { status: "none", objective: "A short completed goal." });
    const learned = __test.historyBodyFingerprint(rollout, threadID);
    assert.notEqual(learned, before);
    assert.equal(__test.historyTurnsFromTail(rollout, threadID, 5)[0].messages[0].Content, "A short completed goal.");
    __test.rememberVisibleGoalBody(threadID, { status: "none" });
    assert.equal(__test.historyBodyFingerprint(rollout, threadID), learned);
    __test.rememberVisibleGoalBody(threadID, { status: "running", objective: "The next goal." });
    assert.notEqual(__test.historyBodyFingerprint(rollout, threadID), learned);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("native user_goal and structured goal update survive restart and keep goal continuation output", () => {
  const threadID = "55555555-5555-4555-8555-555555555555";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-native-user-goal-"));
  const rollout = path.join(dir, "rollout.jsonl");
  const objective = 'Finish the Windows goal: "quoted"\nand keep this second line.';
  const rows = [{
    type: "response_item", timestamp: "2026-08-18T14:29:00.000Z",
    payload: {
      type: "message", id: "native-goal-user", role: "user",
      content: [{ type: "input_text", text: `<codex_internal_context source="user_goal">\nUser set the goal: ${JSON.stringify(objective)}\n</codex_internal_context>` }],
      internal_chat_message_metadata_passthrough: { turn_id: "goal-submission", content_item_kinds: ["user.goal"] },
    },
  }, {
    type: "event_msg", payload: { type: "thread_goal_updated", threadId: threadID, goal: { threadId: threadID, objective, status: "active" } },
  }, {
    type: "event_msg", timestamp: "2026-08-18T14:29:01.000Z", payload: { type: "task_started", turn_id: "goal-execution" },
  }, {
    type: "response_item", payload: {
      type: "message", id: "goal-continuation", role: "user",
      content: [{ type: "input_text", text: '<codex_internal_context source="goal">\nContinuing toward the active goal. Private runtime instructions.\n</codex_internal_context>' }],
      internal_chat_message_metadata_passthrough: { turn_id: "goal-execution", content_item_kinds: ["goal.internal_context"] },
    },
  }, {
    type: "response_item", timestamp: "2026-08-18T14:29:05.000Z", payload: {
      type: "message", id: "native-goal-final", role: "assistant", phase: "final_answer",
      content: [{ type: "output_text", text: "WIN-GOAL-OK" }],
      internal_chat_message_metadata_passthrough: { turn_id: "goal-execution" },
    },
  }];
  const write = () => fs.writeFileSync(rollout, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  try {
    write();
    // No runtime observation or remembered goal: all anchors come from the
    // append-only native rollout, as after a plugin restart.
    const running = __test.historyTurnsFromTail(rollout, threadID, 5);
    assert.equal(running.length, 1);
    assert.equal(running[0].turn_id, "native-goal-user");
    assert.equal(running[0].messages[0].Content, objective);
    assert.equal(running[0].messages[1].Status, "running");
    assert.equal(__test.latestRecordedTurnLifecycle(rollout, threadID), null);
    rows.push({ type: "event_msg", timestamp: "2026-08-18T14:29:05.100Z", payload: { type: "task_complete", turn_id: "goal-execution", last_agent_message: "WIN-GOAL-OK" } });
    write();
    const completed = __test.historyTurnsFromTail(rollout, threadID, 5);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].messages[1].Status, "completed");
    assert.equal(completed[0].messages.at(-1).Content, "WIN-GOAL-OK");
    assert.equal(__test.latestRecordedTurnLifecycle(rollout, threadID).status, "completed");
    assert.doesNotMatch(JSON.stringify(completed), /codex_internal_context|Private runtime|Continuing toward/);
    // The structured protocol value wins even if the display prose changes.
    rows[0].payload.content[0].text = '<codex_internal_context source="user_goal">\nchanged native prose\n</codex_internal_context>';
    write();
    assert.equal(__test.historyTurnsFromTail(rollout, threadID, 5)[0].messages[0].Content, objective);
    // Some goal runs emit their visible response before the completion tool.
    // A trailing empty final_answer must not move the reply into collapsed steps.
    rows[4].payload.phase = "commentary";
    rows.splice(-1, 0, {
      type: "response_item", payload: { type: "function_call", name: "update_goal", call_id: "goal-done", arguments: "{}" },
    }, {
      type: "response_item", payload: {
        type: "message", id: "empty-final", role: "assistant", phase: "final_answer",
        content: [{ type: "output_text", text: "  " }],
      },
    });
    write();
    const messages = __test.historyTurnsFromTail(rollout, threadID, 5)[0].messages;
    assert.equal(messages.at(-1).Content, "WIN-GOAL-OK");
    assert.doesNotMatch(JSON.stringify(messages[1].Progress), /WIN-GOAL-OK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("goal envelope without verified continuation metadata keeps an internal boundary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-codex-private-goal-boundary-"));
  const rollout = path.join(dir, "rollout.jsonl");
  try {
    const rows = [{
      type: "response_item", payload: { type: "message", id: "visible-user", role: "user", content: [{ type: "input_text", text: "Visible request" }] },
    }, {
      type: "response_item", payload: { type: "message", id: "internal-user", role: "user", content: [{ type: "input_text", text: '<codex_internal_context source="goal">private unverified envelope</codex_internal_context>' }] },
    }, {
      type: "response_item", payload: { type: "message", id: "internal-answer", role: "assistant", content: [{ type: "output_text", text: "private internal answer" }] },
    }];
    fs.writeFileSync(rollout, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const turns = __test.historyTurnsFromTail(rollout, "66666666-6666-4666-8666-666666666666", 5);
    assert.equal(turns.length, 1);
    assert.doesNotMatch(JSON.stringify(turns), /private internal answer|private unverified/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
