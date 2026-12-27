// Export and import from Settings: the only backup Slate has
import { fireEvent, render, screen } from "@testing-library/react-native";
import { Alert, Share } from "react-native";

import { DataSettings } from "@/components/settings/DataSettings";
import * as repo from "@/lib/logic/repo";

import { answerAlert, app, freshApp, settle, TODAY } from "./helpers";

// The phone's files, by path; `picked` is what the file picker hands back (null = cancelled)
const mockDisk = { files: new Map<string, string>(), picked: null as string | null };
jest.mock("expo-file-system", () => {
  class File {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join("/");
    }
    create() {}
    writeSync(text: string) {
      mockDisk.files.set(this.uri, text);
    }
    async text() {
      return mockDisk.files.get(this.uri)!;
    }
    static async pickFileAsync() {
      if (mockDisk.picked === null) throw new Error("cancelled");
      return new File(mockDisk.picked);
    }
  }
  return { File, Paths: { cache: "cache" } };
});
jest.mock("expo-updates", () => ({ reloadAsync: jest.fn(async () => {}) }));

beforeEach(async () => {
  await freshApp();
  mockDisk.files.clear();
  mockDisk.picked = null;
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const titles = async () => (await repo.listAllTasks()).map((t) => t.title);

test("export, lose things, import: they're back, but only after saying yes", async () => {
  const share = jest.spyOn(Share, "share").mockResolvedValue({ action: "sharedAction", activityType: undefined });
  await app().createTask({ title: "Paint café 🎨", notes: 'say "hi"\nthen go' });
  await app().createHabit({ title: "Read", days: "1,3" });
  await render(<DataSettings />);
  await fireEvent.press(screen.getByText("Export"));
  await settle();
  const file = (share.mock.calls[0][0] as { url: string }).url;
  expect(file).toMatch(new RegExp(`slate-backup-${TODAY}\\.json$`));

  await app().deleteTask(app().slateTasks[0].id);
  await app().createTask({ title: "Added since" });
  mockDisk.picked = file;

  answerAlert("Cancel");
  await fireEvent.press(screen.getByText("Import"));
  await settle();
  expect(await titles()).toEqual(["Added since"]);

  answerAlert("Replace");
  await fireEvent.press(screen.getByText("Import"));
  await settle();
  await app().refreshData();
  expect(app().slateTasks).toMatchObject([{ title: "Paint café 🎨", notes: 'say "hi"\nthen go' }]);
  expect(app().activeHabits).toMatchObject([{ title: "Read", days: "1,3", isActive: true }]);
});

test("the wrong file, or backing out of the picker, changes nothing", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await app().createTask({ title: "Keep me" });
  await render(<DataSettings />);
  await fireEvent.press(screen.getByText("Import")); // cancelled
  await settle();
  expect(alert).not.toHaveBeenCalled();

  mockDisk.files.set("photo.json", '{"some":"other app"}');
  mockDisk.picked = "photo.json";
  await fireEvent.press(screen.getByText("Import"));
  await settle();
  expect(alert).toHaveBeenCalledWith("Couldn't import", "That file isn't a Slate backup.");
  expect(await titles()).toEqual(["Keep me"]);
});
