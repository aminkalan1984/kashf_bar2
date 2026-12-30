import { test, expect } from "@playwright/test";

test("manual freight, route watch, partner export and operator labels", async ({
  page,
  request,
}) => {
  const headers = { "X-Kashf": "monitor" };
  const post = async (data: object) => {
    const result = await request.post("/api/monitor", { headers, data });
    expect(result.ok()).toBe(true);
    return result.json();
  };
  const text =
    "اعلام بار از اصفهان به بندرعباس ۲۰ تن میلگرد نیازمند کامیون تماس ۰۹۱۲۱۲۳۴۵۶۷";
  const data = { action: "manual", text, published: Date.now() };
  await post(data);
  await post(data);
  const criteria = { origin: "اصفهان", query: "میلگرد", source: "manual" };
  const partner = await post({ action: "partner-v1", criteria });
  expect(partner.total).toBe(1);
  expect(partner.items[0]).not.toHaveProperty("text");
  await page.goto("/");
  await page.getByRole("navigation").getByText("تقاضاهای بار").click();
  await page.getByText("جست‌وجوی پیشرفته و اعلان مسیر").click();
  const panel = page.locator(".ops");
  await panel.locator('[name="origin"]').fill("اصفهان");
  await panel.getByText("جست‌وجوی بار فعال").click();
  await expect(panel.getByText("۱ بار فعال")).toBeVisible();
  await panel.getByText("ذخیره و اعلان در این مرورگر").click();
  await expect(panel.getByText(/اعلان فعال/)).toBeVisible();
  await page.getByLabel("اعلان‌ها").click();
  await expect(page.getByText(/خواندم/)).toBeVisible();
  await post({
    action: "review",
    id: partner.items[0].id,
    verdict: "closed",
    note: "تکمیل",
  });
  expect((await post({ action: "partner-v1", criteria })).total).toBe(0);
  const health = await post({ action: "health" });
  expect(health.python).toBe(true);
  expect(health.quality).toContainEqual(
    expect.objectContaining({ source: "manual", samples: 1 }),
  );
});
