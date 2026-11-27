/**
 * leave-disconnect — 主动离开 vs 掉线: when a player's dot leaves the canvas.
 *
 * The field is 800x600. 甲 stands at 260,410 with score 6; 乙 stands at
 * 120,150 with score 3 and never moves. Two ways to leave, two timings:
 *
 *   主动离开 (consented leave — the player clicked "leave"):
 *     the SAME tick the leave lands, the roster no longer has him and the
 *     canvas stops drawing his dot — the stopwatch hasn't reached 1 second.
 *
 *   掉线 (dropped connection — the line broke, and he never comes back):
 *     the seat is held for reconnection (MyRoom: allowReconnection 10s).
 *     At t+9s the dot is still at 260,410 with score 6 — held exactly in
 *     place, no drift. Only when the full 10s window closes does he leave
 *     the roster — and roster and canvas change together.
 *
 * MyRoom handles both exits in one onLeave, branching on the close code
 * ("收到一起再按离开的原因分开"). The split style (onDrop + onLeave) would
 * be equally valid — this test pins the observable timing either way.
 *
 *   pnpm exec tsx --test --test-force-exit test/leave-disconnect.test.ts
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leave-test-secret';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'leave-test-session';
process.env.NODE_ENV = 'test';

import assert from 'node:assert';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// MyRoom boots a GameDatabase that writes colyseus.db relative to cwd —
// give this test its own scratch dir (same trick as docs-database-snippets).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'myroom-leave-'));
process.chdir(tmp);

const { Server, matchMaker } = await import('@colyseus/core');
const { WebSocketTransport } = await import('@colyseus/ws-transport');
const { Client } = await import('@colyseus/sdk');
const { MyRoom } = await import('../src/MyRoom.ts');
const { database } = await import('../src/db/database.ts');

// The spec's fixed marks on the 800x600 field.
const MAP = { width: 800, height: 600 };
const JIA = { x: 260, y: 410, score: 6 }; // 甲
const YI = { x: 120, y: 150, score: 3 };  // 乙

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function sleepUntil(deadline: number) {
  const wait = deadline - Date.now();
  if (wait > 0) { await sleep(wait); }
}

/** Client-side state arrives by patch — poll until pred() holds. */
async function until(pred: () => boolean, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) { assert.fail(`timed out waiting for: ${label}`); }
    await sleep(25);
  }
}

/** What the canvas draws for one player: a dot at (x, y) with its score. */
function dot(state: any, sessionId: string) {
  const p = state?.players?.get(sessionId);
  return p ? { x: p.x, y: p.y, score: p.score } : undefined;
}

function assertDot(state: any, sessionId: string, expected: typeof JIA, who: string) {
  assert.deepStrictEqual(
    dot(state, sessionId),
    expected,
    `${who} must be a dot at ${expected.x},${expected.y} with score ${expected.score}`,
  );
}

function assertField(state: any) {
  assert.strictEqual(state.mapWidth, MAP.width, 'field width stays 800');
  assert.strictEqual(state.mapHeight, MAP.height, 'field height stays 600');
}

let server: InstanceType<typeof Server>;
let endpoint: string;

before(async () => {
  server = new Server({
    transport: new WebSocketTransport({}),
    database, // booted by listen(), same as app.config.ts
    greet: false,
    gracefullyShutdown: false,
  });
  server.define('my_room', MyRoom);
  await server.listen(0); // ephemeral port
  const address = (server.transport as any).server.address();
  endpoint = `ws://127.0.0.1:${address.port}`;
});

after(async () => {
  await server.gracefullyShutdown(false);
  await database.shutdown();
});

/** A fresh room with 甲 and 乙 seated on their marks, confirmed on 乙's canvas. */
async function seatJiaAndYi() {
  const { roomId } = await matchMaker.createRoom('my_room', {});
  const room = matchMaker.getLocalRoomById(roomId) as InstanceType<typeof MyRoom>;

  const jia = await new Client(endpoint).joinById(roomId);
  const yi = await new Client(endpoint).joinById(roomId);

  // onJoin spawns everyone at a random spot — nail both to the spec's marks.
  const jiaPlayer = room.state.players.get(jia.sessionId)!;
  jiaPlayer.x = JIA.x; jiaPlayer.y = JIA.y; jiaPlayer.score = JIA.score;
  const yiPlayer = room.state.players.get(yi.sessionId)!;
  yiPlayer.x = YI.x; yiPlayer.y = YI.y; yiPlayer.score = YI.score;

  // 乙's canvas shows both dots where the spec put them.
  await until(() => {
    const j = dot(yi.state, jia.sessionId);
    const y = dot(yi.state, yi.sessionId);
    return j?.x === JIA.x && j?.y === JIA.y && j?.score === JIA.score
      && y?.x === YI.x && y?.y === YI.y && y?.score === YI.score;
  }, 3000, 'both dots visible on the canvas of 乙');
  assertField(yi.state);

  return { room, jia, yi };
}

describe('my_room: 主动离开 vs 掉线', () => {

  it('主动离开 (consented leave): roster and canvas lose 甲 in the same tick', { timeout: 30_000 }, async () => {
    const { room, jia, yi } = await seatJiaAndYi();
    const jiaId = jia.sessionId;
    const yiId = yi.sessionId;

    // Snapshot 乙's FIRST canvas update after the leave. Empty patches are
    // never broadcast, so the first onStateChange here IS the removal —
    // 甲's dot must be gone already, not one tick later.
    let firstUpdate: { jia: ReturnType<typeof dot>, yi: ReturnType<typeof dot>, w: number, h: number } | undefined;
    yi.onStateChange.once((state: any) => {
      firstUpdate = { jia: dot(state, jiaId), yi: dot(state, yiId), w: state.mapWidth, h: state.mapHeight };
    });

    const t0 = Date.now();
    await jia.leave(); // 自己点了离开 — consented

    // 同一拍: the leave round-trip ends with 甲 already off the roster,
    // the stopwatch nowhere near 1 second.
    assert.strictEqual(room.state.players.has(jiaId), false, 'roster lost 甲 in the same tick');
    assert.ok(Date.now() - t0 < 1000, `甲 gone before the stopwatch reaches 1s (took ${Date.now() - t0}ms)`);

    // 乙 and the field are untouched — server side.
    assertDot(room.state, yiId, YI, '乙 (roster)');
    assertField(room.state);

    // 画布: the first canvas update already lacks 甲; 乙's dot stays put.
    await until(() => firstUpdate !== undefined, 1000, 'first canvas update after the leave');
    assert.strictEqual(firstUpdate!.jia, undefined, 'canvas dropped 甲 on the first update');
    assert.deepStrictEqual(firstUpdate!.yi, YI, '乙 (canvas)');
    assert.strictEqual(firstUpdate!.w, MAP.width, 'field width stays 800');
    assert.strictEqual(firstUpdate!.h, MAP.height, 'field height stays 600');
  });

  it('掉线 (dropped connection): dot held at 9s, gone once the 10s window closes', { timeout: 30_000 }, async () => {
    const { room, jia, yi } = await seatJiaAndYi();
    const jiaId = jia.sessionId;
    const yiId = yi.sessionId;

    // 线断了 — and he never makes it back (no auto-reconnect from his side).
    jia.reconnection.enabled = false;

    const t0 = Date.now();
    await jia.leave(false); // unconsented: the connection drops

    // —— 第 9 秒这一眼 ——
    // The seat is still held: roster and canvas both keep 甲 at 260,410
    // with score 6. Nine seconds without a single move message — the dot
    // must not have drifted.
    await sleepUntil(t0 + 9_000);
    assertDot(room.state, jiaId, JIA, '甲 (roster, t+9s)');
    assertDot(yi.state, jiaId, JIA, '甲 (canvas, t+9s)');
    assertDot(room.state, yiId, YI, '乙 (roster, t+9s)');
    assertDot(yi.state, yiId, YI, '乙 (canvas, t+9s)');
    assertField(room.state);
    assertField(yi.state);

    // —— 第 10 秒这一眼 ——
    // The reconnection window closes with him still away: only now does he
    // leave the roster, and the canvas follows in the same patch stream.
    await until(() => !room.state.players.has(jiaId), 6_000, '甲 off the roster once the 10s window closed');
    assert.ok(Date.now() - t0 >= 9_900, `not a tick before the full 10s (was ${Date.now() - t0}ms)`);

    await until(() => dot(yi.state, jiaId) === undefined, 2_000, '甲 off the canvas of 乙');
    assertDot(room.state, yiId, YI, '乙 (roster, after the window)');
    assertDot(yi.state, yiId, YI, '乙 (canvas, after the window)');
    assertField(room.state);
    assertField(yi.state);
  });
});
