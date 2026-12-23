import assert from "node:assert/strict";
import { matchSeasons, parseSeason } from "../src/shared/model/seasonMatch.ts";

function item(id, title, seriesId, season = parseSeason(title)?.season) {
  return { id, title, season, series_id: seriesId, tags: [], cover: "" };
}

const finaleTitle = "凡人修仙之一罐灵草到道祖第五十季完结篇";
assert.equal(parseSeason(finaleTitle)?.season, 50);
const finale = matchSeasons(
  item(49, "凡人修仙之一罐灵草到道祖第四十九季", "can-xian"),
  [item(50, finaleTitle, "can-xian")],
  new Set([50]), new Set(), new Set(),
);
assert.equal(finale.next?.id, 50);
console.log("PASS: an ending label preserves the explicit fiftieth season");

const official = [
  item(1, "天道余途：苍途问道", "tian-dao", 1),
  ...[2, 3, 4, 5, 6].map(season => item(season, `天道余途：苍途问道${season}`, "tian-dao")),
];
for (const current of official) {
  const result = matchSeasons(current, official, new Set(), new Set(), new Set());
  assert.equal(result.next?.id, current.id < 6 ? current.id + 1 : undefined);
  assert.deepEqual(result.seasons.map(entry => entry.id), official.map(entry => entry.id));
  assert.deepEqual(result.suggestions, []);
}
console.log("PASS: one official series accepts trailing-digit numbering for seasons 1 through 6");

const ordinary = item(1, "示例作品");
const candidate = { ...item(2, "示例作品2"), author: "作者" };
const weak = matchSeasons({ ...ordinary, season: 1, author: "作者" }, [candidate],
  new Set(), new Set(), new Set());
assert.equal(weak.next, undefined);
assert.deepEqual(weak.suggestions.map(entry => entry.id), [2]);
assert.equal(parseSeason("示例作品第二季花絮"), undefined);
console.log("PASS: unconfirmed trailing digits and extras stay unconfirmed");
