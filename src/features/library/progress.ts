import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useMemo } from "react";
import type { Chapter } from "../playback/native/tracks";

type Info = { resume: number; chapters: Chapter[]; sync: boolean };
type Report = { event: "start" | "progress" | "stop" | "ended"; time: number; paused: boolean };
const writes = new Map<string, Promise<void>>();

// A quick replay must not overtake the preceding stop for the same file.
export async function playbackInfo(id: string): Promise<Info> {
  await writes.get(id);
  return invoke<Info>("library_playback_info", { id });
}

function reporter(id: string, info: Info) {
  let time = info.resume, duration = 0, running = false, paused = true, sent = 0;
  let pending: Report | undefined;
  const push = (event: Report["event"]) => {
    if (!info.sync) return;
    sent = performance.now();
    const report = { event, time, paused };
    if (event === "progress" && pending) { Object.assign(pending, report); return; }
    pending = event === "progress" ? report : undefined;
    const task = (writes.get(id) ?? Promise.resolve()).then(async () => {
      if (pending === report) pending = undefined;
      await invoke("library_report_playback", { id, ...report });
    }).catch(() => {});
    writes.set(id, task);
    void task.then(() => { if (writes.get(id) === task) writes.delete(id); });
  };
  return {
    duration(value: number) { if (Number.isFinite(value) && value > 0) duration = value; },
    time(value: number) {
      if (!Number.isFinite(value) || value < 0) return;
      if (!running && info.resume > 1 && value < 1 && time === info.resume) return;
      const jumped = Math.abs(time - value) >= 5;
      time = value;
      if (running && (jumped || (!paused && performance.now() - sent > 15000))) push("progress");
    },
    play() {
      if (running && !paused) return;
      paused = false;
      push(running ? "progress" : "start");
      running = true;
    },
    pause() {
      if (!running || paused) return;
      paused = true;
      push("progress");
    },
    finish(ended = false) {
      if (!running) return;
      running = false;
      paused = true;
      if (ended && duration > 0) time = duration;
      push(ended ? "ended" : "stop");
    },
  };
}

export function useLibraryProgress(item: { id: string; info: Info }) {
  const current = useMemo(() => reporter(item.id, item.info), [item.id, item.info]);
  useLayoutEffect(() => () => current.finish(), [current]);
  return current;
}

export type PlaybackInfo = Info;
