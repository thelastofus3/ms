import { expect, test } from "@playwright/test";
import { reconstructedRoom } from "./room-fixture";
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
  await page.getByRole("complementary", { name: "Test avatars" }).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("list", { name: "Placed test avatars" })).toHaveCount(0);
  await page.getByRole("button", { name: "Leave test mode" }).click();
  await expect(page.getByRole("complementary", { name: "Test avatars" })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("room-test-avatars:legacy-reconstructed"))).toBeNull();
  await expect(page.getByRole("alert")).toHaveCount(0);
});
