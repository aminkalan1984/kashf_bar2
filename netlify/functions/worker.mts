import { work } from "../../src/server/monitor";

export default async () => {
  const result = await work();
  console.info("monitor worker", result);
};

export const config = { schedule: "* * * * *" };
