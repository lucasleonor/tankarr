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
// to the service recycle bin) awaits the operator's decision.
const failedRefusal = (overrides: Partial<TorrentDownload> = {}): TorrentDownload => ({
  ...release, status: "failed", message: REFUSAL_MESSAGE, ...overrides,
});
const notify = vi.fn();
beforeEach(() => {
  notify.mockReset();
  vi.spyOn(api, "jobsSummary").mockResolvedValue({ active: 0, counts: {}, series: [] });
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "torrents").mockResolvedValue([release]);
  vi.spyOn(api, "foreignTorrents").mockResolvedValue([]);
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
  // One panel for every refusal type: the refusal message and the release file list render alike.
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

it("select-all toggles every row on and off and keeps submit disabled at zero selected", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-03.cbz");
  const checkbox = (path: string) => within(dialog).getByLabelText(`Select file ${path}`) as HTMLInputElement;
  // Both rows start selected: the toggle offers to unselect all.
  expect(within(dialog).getByRole("button", { name: "Unselect all" })).toBeTruthy();
  expect(within(dialog).getByText("2 of 2 selected")).toBeTruthy();
  expect(checkbox("pack/vol-03.cbz").checked).toBe(true);
  expect(checkbox("pack/vol-04.cbz").checked).toBe(true);
  expect((within(dialog).getByRole("button", { name: "Force import 2 files" }) as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(within(dialog).getByRole("button", { name: "Unselect all" }));
  expect(checkbox("pack/vol-03.cbz").checked).toBe(false);
  expect(checkbox("pack/vol-04.cbz").checked).toBe(false);
  expect(within(dialog).getByText("0 of 2 selected")).toBeTruthy();
  expect((within(dialog).getByRole("button", { name: "Force import 0 files" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(dialog).getByText("Select at least one file to import.")).toBeTruthy();

  fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
  expect(checkbox("pack/vol-03.cbz").checked).toBe(true);
  expect(checkbox("pack/vol-04.cbz").checked).toBe(true);
  expect(within(dialog).getByText("2 of 2 selected")).toBeTruthy();
  expect((within(dialog).getByRole("button", { name: "Force import 2 files" }) as HTMLButtonElement).disabled).toBe(false);
});

it("replace-all/replace-none toggle every already-owned row and show the replaceable count", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  vi.mocked(api.torrentContents).mockResolvedValue({
    ...contents,
    files: [
      { path: "pack/vol-03.cbz", size: 256, pages: 10, volume: "3", chapter: null, numbered: true, contested: false, already_owned: false },
      { path: "pack/vol-04.cbz", size: 288, pages: 12, volume: "4", chapter: null, numbered: true, contested: false, already_owned: true },
      { path: "pack/vol-05.cbz", size: 300, pages: 14, volume: "5", chapter: null, numbered: true, contested: false, already_owned: true },
    ],
  });
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-05.cbz");
  const replaceOf = (path: string) => within(dialog).getByLabelText(`Replace the existing book for ${path}`) as HTMLInputElement;
  // Only already-owned rows are replaceable, and the count says so.
  expect(within(dialog).getByText("2 replaceable")).toBeTruthy();
  expect(within(dialog).queryByLabelText("Replace the existing book for pack/vol-03.cbz")).toBeNull();
  expect(replaceOf("pack/vol-04.cbz").checked).toBe(false);
  expect(replaceOf("pack/vol-05.cbz").checked).toBe(false);

  fireEvent.click(within(dialog).getByRole("button", { name: "Replace all" }));
  expect(replaceOf("pack/vol-04.cbz").checked).toBe(true);
  expect(replaceOf("pack/vol-05.cbz").checked).toBe(true);

  fireEvent.click(within(dialog).getByRole("button", { name: "Replace none" }));
  expect(replaceOf("pack/vol-04.cbz").checked).toBe(false);
  expect(replaceOf("pack/vol-05.cbz").checked).toBe(false);
});

it("warns only while a selected row has replace checked", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-04.cbz");
  // Nothing selected for replacement yet: no banner.
  expect(within(dialog).queryByText(/will be replaced/)).toBeNull();

  fireEvent.click(within(dialog).getByLabelText("Replace the existing book for pack/vol-04.cbz"));
  expect(within(dialog).getByText("1 existing file will be replaced — the current file is moved to the recycle bin, not deleted.")).toBeTruthy();

  // Deselecting the row hides the warning again: only selected rows count.
  fireEvent.click(within(dialog).getByLabelText("Select file pack/vol-04.cbz"));
  expect(within(dialog).queryByText(/will be replaced/)).toBeNull();

  fireEvent.click(within(dialog).getByLabelText("Select file pack/vol-04.cbz"));
  expect(within(dialog).getByText(/will be replaced/)).toBeTruthy();
  // Unticking replace removes the banner.
  fireEvent.click(within(dialog).getByLabelText("Replace the existing book for pack/vol-04.cbz"));
  expect(within(dialog).queryByText(/will be replaced/)).toBeNull();
});

it("keeps the 'Replace existing' label only in the column header, rows hold the bare checkbox", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-04.cbz");
  expect(within(dialog).getByRole("columnheader", { name: "Replace existing" })).toBeTruthy();
  // Exactly one occurrence: the header; row cells no longer repeat the label.
  expect(within(dialog).queryAllByText("Replace existing")).toHaveLength(1);
  expect(within(dialog).getByLabelText("Replace the existing book for pack/vol-04.cbz")).toBeTruthy();
});

it("file select-all still toggles every row next to the replace toggles", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-03.cbz");
  const checkbox = (path: string) => within(dialog).getByLabelText(`Select file ${path}`) as HTMLInputElement;
  const replaceOf = (path: string) => within(dialog).getByLabelText(`Replace the existing book for ${path}`) as HTMLInputElement;

  fireEvent.click(within(dialog).getByRole("button", { name: "Unselect all" }));
  expect(checkbox("pack/vol-03.cbz").checked).toBe(false);
  expect(checkbox("pack/vol-04.cbz").checked).toBe(false);
  // The per-row replace checkbox stays disabled while its row is unselected.
  expect(replaceOf("pack/vol-04.cbz").disabled).toBe(true);

  fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
  expect(checkbox("pack/vol-03.cbz").checked).toBe(true);
  expect(checkbox("pack/vol-04.cbz").checked).toBe(true);
  expect(replaceOf("pack/vol-04.cbz").disabled).toBe(false);
});

it("renders skipped entries with their reason, including in the empty state", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  vi.mocked(api.torrentContents).mockResolvedValue({
    ...contents,
    files: [],
    skipped: [
      { path: "pack/readme.txt", reason: "No images found in archive" },
      { path: "pack/cover.jpg", reason: "Not a comic archive" },
    ],
  });
  activity();
  const dialog = await openForcePanel();
  // The empty state still says why nothing was importable.
  expect(await within(dialog).findByText("This release has no importable files")).toBeTruthy();
  expect(within(dialog).getByText("Skipped files (2)")).toBeTruthy();
  expect(within(dialog).getByText("pack/readme.txt — No images found in archive")).toBeTruthy();
  expect(within(dialog).getByText("pack/cover.jpg — Not a comic archive")).toBeTruthy();
  expect((within(dialog).getByRole("button", { name: "Force import 0 files" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps a partial row in the active list with its 'Imported X of Y' message, Force import and Dismiss", async () => {
  vi.mocked(api.torrents).mockResolvedValue([
    { ...release, status: "partial", message: "Imported 1 of 3 books", content_path: "/downloads/pack" },
  ]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  // Non-terminal while the payload is retained: pill, message and both actions.
  expect((await screen.findAllByText("Partial")).length).toBeGreaterThan(0);
  expect(screen.getByText("Imported 1 of 3 books")).toBeTruthy();
  expect(screen.getByTitle("Force import")).toBeTruthy();
  expect(screen.getByTitle("Dismiss")).toBeTruthy();
  expect(screen.queryByText("The queue is empty")).toBeNull();
});

it.each([
  ["its refusal message", { qbit_state: "review_required" }],
  ["a language-review verdict", { qbit_state: "review_required", message: "Release held for language review.", language_evidence: { verdict: "review" } }],
] as const)("renders a Rejected pill for a failed row flagged by %s", async (_flag, overrides) => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal(overrides)]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  // Headline and row both read "Rejected", never "Failed".
  expect((await screen.findAllByText("Rejected")).length).toBeGreaterThan(0);
  expect(screen.queryByText("Failed")).toBeNull();
});

it("renders a Failed pill for a failed row that is not an import refusal", async () => {
  vi.mocked(api.torrents).mockResolvedValue([
    failedRefusal({
      message: "qBittorrent unreachable: connection refused",
      language_evidence: { retired_payload: "/downloads/.tankarr-download-recycle/fixture/Example release" },
    }),
  ]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  expect((await screen.findAllByText("Failed")).length).toBeGreaterThan(0);
  expect(screen.queryByText("Rejected")).toBeNull();
});

it("renders a Partial pill for a partial row", async () => {
  vi.mocked(api.torrents).mockResolvedValue([
    { ...release, status: "partial", message: "Imported 1 of 3 books", content_path: "/downloads/pack" },
  ]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  expect((await screen.findAllByText("Partial")).length).toBeGreaterThan(0);
  expect(screen.queryByText("Rejected")).toBeNull();
  expect(screen.queryByText("Failed")).toBeNull();
});

it("dismisses a failed row with discardTorrent(id, false) after confirming", async () => {
  const discardSpy = vi.spyOn(api, "discardTorrent").mockResolvedValue({ id: 7, discarded: true, torrent_files_deleted: false });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  fireEvent.click(await screen.findByTitle("Dismiss"));
  await waitFor(() => expect(discardSpy).toHaveBeenCalledWith(7, false));
  await waitFor(() => expect(notify).toHaveBeenCalledWith("success", "Release dismissed."));
});

it("does not dismiss a failed row when the confirm is declined", async () => {
  const discardSpy = vi.spyOn(api, "discardTorrent").mockResolvedValue({ id: 7, discarded: true, torrent_files_deleted: false });
  vi.spyOn(window, "confirm").mockReturnValue(false);
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  fireEvent.click(await screen.findByTitle("Dismiss"));
  expect(window.confirm).toHaveBeenCalledTimes(1);
  expect(discardSpy).not.toHaveBeenCalled();
});

it("links the provider page with 'Open on {source}' when no client URL is set", async () => {
  vi.mocked(api.torrents).mockResolvedValue([
    { ...release, source_url: "https://nyaa.si/view/2053711", indexer: "Nyaa.si", client_url: null },
  ]);
  activity();
  await screen.findByRole("link", { name: "Example series" });
  fireEvent.click(screen.getByTitle("Show items"));
  const link = await screen.findByTitle("Open on Nyaa.si");
  expect(link.getAttribute("href")).toBe("https://nyaa.si/view/2053711");
  expect(link.getAttribute("target")).toBe("_blank");
});

it("closes the force-import modal without waiting for the import response", async () => {
  vi.mocked(api.torrents).mockResolvedValue([failedRefusal({ qbit_state: "review_required" })]);
  // The request stays in flight: the endpoint runs the import synchronously
  // and a big pack can take a while.
  let settle!: (value: TorrentDownload) => void;
  const importSpy = vi
    .spyOn(api, "importTorrent")
    .mockImplementation(() => new Promise<TorrentDownload>((resolve) => { settle = resolve; }));
  activity();
  const dialog = await openForcePanel();
  await within(dialog).findByText("pack/vol-03.cbz");
  const torrentsBefore = vi.mocked(api.torrents).mock.calls.length;
  fireEvent.click(within(dialog).getByRole("button", { name: "Force import 2 files" }));
  await waitFor(() => expect(importSpy).toHaveBeenCalledTimes(1));
  // The modal is gone while the request is still pending; the UI stays usable.
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Force import" })).toBeNull());
  expect(vi.mocked(api.torrents).mock.calls.length).toBe(torrentsBefore);
  // When the response settles, the toast and the refreshed job list land.
  settle({ ...release, status: "imported", message: "Imported" });
  await waitFor(() => expect(notify).toHaveBeenCalledWith("success", "Force import started."));
  await waitFor(() => expect(vi.mocked(api.torrents).mock.calls.length).toBeGreaterThan(torrentsBefore));
});
