import { expect, test } from "@playwright/test";
import { collisionGlb, reconstructedRoom } from "./room-fixture";
import { defaultAvatar } from "./rig-fixture";

test("test mode places an animated avatar on the floor, switches and loops its animations and removes it", async ({ page }) => {
  await reconstructedRoom(page);
  await defaultAvatar(page);
  await page.goto("/#room-viewer?job=legacy-reconstructed");
  const toggle = page.getByRole("button", { name: "Test avatars", exact: true });
  await expect(toggle).toBeEnabled({ timeout: 15000 });
  await toggle.click();
  const panel = page.getByRole("complementary", { name: "Test avatars" });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("combobox", { name: "Test avatar look" })).toHaveValue("default");
  // From above, the middle of the view is the middle of the floor; the top edge is beyond the room's walking area.
  await page.getByRole("button", { name: "Top view" }).click();
  const box = (await page.getByLabel("Interactive room").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + 80);
  await expect(page.locator(".room-explorer-status")).toContainText("outside the room's walking area");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const placed = panel.getByRole("list", { name: "Placed test avatars" }).getByRole("button");
  await expect(placed).toHaveCount(1);
  // The renderer reports the clip it is playing once the avatar has loaded.
  await expect(placed.first()).toContainText("Avatar 1");
  await expect(placed.first()).toContainText("Idle");

  await panel.getByRole("combobox", { name: "Animation" }).selectOption("wave");
  await expect(placed.first()).toContainText("Wave");
  await panel.getByRole("checkbox", { name: "Random loop" }).check();
  await panel.getByRole("spinbutton", { name: "Shortest clip, seconds" }).fill("0.5");
  await panel.getByRole("spinbutton", { name: "Longest clip, seconds" }).fill("1");
  await expect(placed.first()).toContainText("random loop");
  // A different clip follows within a second.
  await expect(placed.first()).not.toContainText("Wave", { timeout: 5000 });

  // The scene survives a reload of the tab, then the avatar is removed and test mode left.
  await page.reload();
  await expect(page.getByRole("complementary", { name: "Test avatars" }).getByRole("list", { name: "Placed test avatars" }).getByRole("button")).toHaveCount(1, { timeout: 15000 });
  const panelAgain = page.getByRole("complementary", { name: "Test avatars" });
  await panelAgain.getByRole("button", { name: "Move…" }).click();
  await expect(panelAgain).toContainText("Escape cancels");
  await page.keyboard.press("Escape");
  await expect(panelAgain.getByRole("button", { name: "Move…" })).toHaveAttribute("aria-pressed", "false");
  await panelAgain.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("list", { name: "Placed test avatars" })).toHaveCount(0);
  await page.getByRole("button", { name: "Leave test mode" }).click();
  await expect(page.getByRole("complementary", { name: "Test avatars" })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("room-test-avatars:legacy-reconstructed"))).toBeNull();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a click on a table top is refused instead of placing the avatar on the floor under it", async ({ page }) => {
  // A 2 × 2 m table top 0.75 m high in the middle of the room.
  await reconstructedRoom(page, undefined, undefined, collisionGlb([[-5, -5, 5, 5, 0], [-1, -1, 1, 1, 0.75]]));
  await defaultAvatar(page);
  await page.goto("/#room-viewer?job=legacy-reconstructed");
  await page.getByRole("button", { name: "Test avatars", exact: true }).click({ timeout: 15000 });
  const panel = page.getByRole("complementary", { name: "Test avatars" });
  await page.getByRole("button", { name: "Top view" }).click();
  const box = (await page.getByLabel("Interactive room").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator(".room-explorer-status")).toContainText("Furniture or a wall stands there");
  await expect(panel.getByRole("list", { name: "Placed test avatars" })).toHaveCount(0);
  // Beside the table, on open floor, it is placed.
  await page.mouse.click(box.x + box.width / 2 + 150, box.y + box.height / 2);
  await expect(panel.getByRole("list", { name: "Placed test avatars" }).getByRole("button")).toHaveCount(1);
});

test("saved test avatars of an older room setup or off the open floor are not restored", async ({ page }) => {
  await reconstructedRoom(page);
  await defaultAvatar(page);
  const spec = (id: string, x: number, version: number) => ({ version, specs: [{ id, name: "Avatar 1", url: "/default-avatar", x, z: 0, yaw: 0, clip: "wave", random: false, min: 2, max: 5 }] });
  await page.addInitScript(value => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); sessionStorage.setItem("room-test-avatars:legacy-reconstructed", value); } }, JSON.stringify(spec("old", 1, 0)));
  await page.goto("/#room-viewer?job=legacy-reconstructed");
  const panel = page.getByRole("complementary", { name: "Test avatars" });
  await expect(panel).toContainText("1 saved test avatar was removed", { timeout: 15000 });
  await expect(panel.getByRole("list", { name: "Placed test avatars" })).toHaveCount(0);
  // Same version, but outside the walking area (the room is 10 × 10 m).
  await page.evaluate(value => sessionStorage.setItem("room-test-avatars:legacy-reconstructed", value), JSON.stringify(spec("outside", 7, 1)));
  await page.reload();
  await expect(page.getByRole("complementary", { name: "Test avatars" })).toContainText("no longer open floor", { timeout: 15000 });
  await page.evaluate(value => sessionStorage.setItem("room-test-avatars:legacy-reconstructed", value), JSON.stringify(spec("inside", 1, 1)));
  await page.reload();
  await expect(page.getByRole("list", { name: "Placed test avatars" }).getByRole("button")).toHaveCount(1, { timeout: 15000 });
});
