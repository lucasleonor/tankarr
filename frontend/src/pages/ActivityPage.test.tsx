import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { AppContext } from "../components";
import type { TorrentContents, TorrentDownload } from "../types";
import ActivityPage from "./ActivityPage";

const release: TorrentDownload = {
  id: 7, manga_id: "series-one", manga_title: "Example series", manga_cover_url: null,
  manga_source_name: null, title: "Example release", status: "completed", imported_paths: [],
  progress: 1, size_bytes: 512, source: "prowlarr", protocol: "torrent", message: "Downloaded",
  source_id: "fixture-release", info_hash: "fixture-hash", language: "en", category: "manga",
  indexer: null, seeders: 1, leechers: 0, trusted: false, remake: false, volume_hint: null,
  chapter_hint: null, publish_at: null, source_url: "", qbit_state: null, content_path: null,
  language_evidence: {}, client_url: null, review_reason: null,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
};
const contents: TorrentContents = {
  id: 7, manga_id: "series-one", title: "Example release",
  files: [
    { path: "pack/vol-03.cbz", size: 256, pages: 10, volume: "3", chapter: null, numbered: true, contested: false, already_owned: false },
    { path: "pack/vol-04.cbz", size: 288, pages: 12, volume: "4", chapter: null, numbered: true, contested: false, already_owned: true },
  ],
  skipped: [],
};
const REFUSAL_MESSAGE = "Import refused: the pages or release language conflict with the series language.";
// A refused download whose payload still exists (retained in place or retired
// to the service recycle bin) awaits the operator's decision (R6/D6).
const failedRefusal = (overrides: Partial<TorrentDownload> = {}): TorrentDownload => ({
  ...release, status: "failed", message: REFUSAL_MESSAGE, ...overrides,
});
const notify = vi.fn();
beforeEach(() => {
  notify.mockReset();
  vi.spyOn(api, "jobsSummary").mockResolvedValue({ active: 0, counts: {}, series: [] });
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "torrents").mockResolvedValue([release]);
  vi.spyOn(api, "torrentContents").mockResolvedValue(contents);
});
afterEach(cleanup);

function activity() {
  render(<AppContext.Provider value={{ health: null, notify, refreshJobs: vi.fn(), refreshHealth: vi.fn() }}><ActivityPage /></AppContext.Provider>);
}

// Expand the single series section and open its row's Force import panel.
async function openForcePanel() {
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  fireEvent.click(await screen.findByTitle("Force import"));
  return screen.findByRole("dialog", { name: "Force import" });
}

it.each(["language", "content"] as const)("does not ask the operator to decide a release's %s review", async (reason) => {
  vi.mocked(api.torrents).mockResolvedValue([{ ...release, review_reason: reason }]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  expect(screen.queryByRole("button", { name: "Confirm English" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Choose files" })).toBeNull();
  expect(screen.queryByRole("option", { name: /Needs review/ })).toBeNull();
  expect(screen.getByTitle("Import now")).toBeTruthy();
});

it("does not present legacy review downloads as active decisions", async () => {
  vi.mocked(api.torrents).mockResolvedValue([{ ...release, status: "review", review_reason: "content" }]);
  activity();
  await screen.findByText("The queue is empty");
  expect(screen.queryByRole("button", { name: "Choose files" })).toBeNull();
  expect(screen.queryByRole("option", { name: /Needs review/ })).toBeNull();
});

it("reports a rejected import as a failure and keeps staging removal explicit", async () => {
  vi.spyOn(api, "importTorrent").mockResolvedValue({ ...release, status: "failed", message: "No unambiguous edition found; staging retained." });
  vi.spyOn(api, "discardTorrent").mockResolvedValue({ id: 7, discarded: true, torrent_files_deleted: true });
  vi.spyOn(window, "confirm").mockReturnValue(false);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  fireEvent.click(screen.getByTitle("Import now"));
  await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "No unambiguous edition found; staging retained."));
  fireEvent.click(screen.getByTitle("Remove release and staging files"));
  expect(window.confirm).toHaveBeenCalledTimes(1);
  expect(api.discardTorrent).not.toHaveBeenCalled();
});

it.each([
  ["retained in place (qbit_state review_required)", { qbit_state: "review_required" }],
  ["retired to the recycle bin (language_evidence.retired_payload)", { language_evidence: { retired_payload: "/downloads/.tankarr-download-recycle/fixture/Example release" } }],
] as const)("keeps a failed torrent row with %s in the active list", async (_retention, overrides) => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal(overrides)]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  // The refused row is still queued: it shows the refusal message and offers Force import.
  expect(await screen.findByTitle("Force import")).toBeTruthy();
  expect(screen.getByText(REFUSAL_MESSAGE)).toBeTruthy();
  expect(screen.queryByText("The queue is empty")).toBeNull();
});

it.each([
  ["language refusal", REFUSAL_MESSAGE],
  ["edition mismatch", "Edition mismatch: Example series is kept as books (3 on disk); this release is a chapter — refused."],
] as const)("opens the same unified Force import panel for a failed row with a %s", async (_kind, message) => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required", message })]);
  activity();
  const dialog = await openForcePanel();
  // One panel for every refusal type (D10): the refusal message and the release file list render alike.
  expect(within(dialog).getByText(message)).toBeTruthy();
  expect(within(dialog).getByText(/Import this release anyway, overriding the refusal\./)).toBeTruthy();
  expect(await within(dialog).findByText("pack/vol-03.cbz")).toBeTruthy();
  expect(vi.mocked(api.torrentContents)).toHaveBeenCalledWith(7);
});

it("pre-fills the per-file volume/chapter inputs with the auto-detected numbers", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  vi.mocked(api.torrentContents).mockResolvedValue({
    ...contents,
    files: [
      { path: "pack/vol-03.cbz", size: 256, pages: 10, volume: "3", chapter: null, numbered: true, contested: false, already_owned: false },
      { path: "pack/ch-12.5.cbz", size: 128, pages: 8, volume: null, chapter: "12.5", numbered: true, contested: false, already_owned: false },
    ],
  });
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-03.cbz");
  const volumeOf = (path: string) => within(dialog).getByLabelText(`Volume for ${path}`) as HTMLInputElement;
  const chapterOf = (path: string) => within(dialog).getByLabelText(`Chapter for ${path}`) as HTMLInputElement;
  expect(volumeOf("pack/vol-03.cbz").value).toBe("3");
  expect(chapterOf("pack/vol-03.cbz").value).toBe("");
  expect(volumeOf("pack/ch-12.5.cbz").value).toBe("");
  expect(chapterOf("pack/ch-12.5.cbz").value).toBe("12.5");
});

it("submits a single importTorrent call with force, selectedPaths, assigned and replacePaths", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  const importSpy = vi.spyOn(api, "importTorrent").mockResolvedValue({ ...release, status: "imported", message: "Imported" });
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-03.cbz");
  // Correct the detected volume and mark the already-owned slot for replacement.
  fireEvent.change(within(dialog).getByLabelText("Volume for pack/vol-03.cbz"), { target: { value: "5" } });
  fireEvent.click(within(dialog).getByLabelText("Replace the existing book for pack/vol-04.cbz"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Force import 2 files" }));
  await waitFor(() => expect(importSpy).toHaveBeenCalledTimes(1));
  expect(importSpy).toHaveBeenCalledWith(7, {
    force: true,
    selectedPaths: ["pack/vol-03.cbz", "pack/vol-04.cbz"],
    assigned: [
      { path: "pack/vol-03.cbz", volume: "5", chapter: undefined },
      { path: "pack/vol-04.cbz", volume: "4", chapter: undefined },
    ],
    replacePaths: ["pack/vol-04.cbz"],
  });
});

it("shows the replace-existing toggle only for slots already in the library", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ language_evidence: { retired_payload: "/downloads/.tankarr-download-recycle/fixture/Example release" } })]);
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-03.cbz");
  // vol-04 is already owned -> toggle rendered; vol-03 is not -> no toggle.
  expect(within(dialog).getByLabelText("Replace the existing book for pack/vol-04.cbz")).toBeTruthy();
  expect(within(dialog).queryByLabelText("Replace the existing book for pack/vol-03.cbz")).toBeNull();
  expect(within(dialog).queryAllByLabelText(/^Replace the existing book for /)).toHaveLength(1);
  expect(within(dialog).queryAllByText(/Already in library/)).toHaveLength(1);
});
