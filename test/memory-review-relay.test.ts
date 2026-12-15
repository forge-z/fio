import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fakeBot, harness, prompts, promptText, withDir } from "./helpers.js";

test(
  "Codex review never holds up a reply and relay routes a paraphrase through an independent selector",
  { timeout: 12000 },
  async () => {
    await withDir("fio-review-", async (dir) => {
      const bot = fakeBot(dir, {}, { FAKE_TOOL_FREE: "1" });
      const command = join(dir, "codex-acp");
      const gate = join(dir, "release"),
        started = join(dir, "started");
      writeFileSync(
        command,
        "#!/bin/sh\nexec " +
          [bot.agent.command, ...bot.agent.args]
            .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
            .join(" "),
        { mode: 0o700 },
      );
      Object.assign(bot.agent, {
        command,
        args: [],
        cwd: join(dir, "workspace"),
      });
      const task = "weekly digest";
      const step = "Lead with risks.";
      const request = "Summarize the past seven days.";
      writeFileSync(
        join(dir, "codex"),
        `#!${process.execPath}
const fs=require("node:fs"),input=fs.readFileSync(0,"utf8");
const {inputs,request,candidates}=JSON.parse(input.trim().split("\\n").at(-1));
function answer(data){
  for(const event of [{type:"thread.started",thread_id:"test"},{type:"turn.started"},{type:"item.completed",item:{type:"agent_message",text:JSON.stringify(data)}},{type:"turn.completed"}])
    console.log(JSON.stringify(event));
}
if(candidates)answer(request===${JSON.stringify(request)}?[candidates[0].id]:[]);
else{
  fs.writeFileSync(${JSON.stringify(started)},"");
  const wait=()=>fs.existsSync(${JSON.stringify(gate)})?
    answer([{id:inputs[0].id,kind:"procedure",trigger:[0,${task.length}],steps:[[${task.length + 2},inputs[0].text.length]]}]):setTimeout(wait,20);
  wait();
}`,
        { mode: 0o700 },
      );
      const h = await harness(dir, bot, {
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
      });
      try {
        const push = async (text: string) => {
          await h.channel.push(text);
          await h.relay.idle();
        };
        await push(task + ". " + step);
        for (let i = 0; i < 200 && !existsSync(started); i++) await delay(20);
        assert.ok(existsSync(started));
        await push("Thanks for helping.");
        assert.deepEqual(h.channel.texts(), ["ok", "ok"]);
        assert.equal(h.store.get("SELECT 1 FROM memory_facts"), undefined);
        writeFileSync(gate, "");
        for (
          let i = 0;
          i < 200 && !h.store.get("SELECT 1 FROM memory_facts");
          i++
        )
          await delay(20);
        await push("/recall clear");
        await push(request);
        assert.ok(promptText(prompts(dir).at(-1)!).includes(step));
        await push("Write a poem about a weekly digest.");
        assert.ok(!promptText(prompts(dir).at(-1)!).includes(step));
      } finally {
        await h.close();
      }
    });
  },
);
