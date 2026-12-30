import { schedule } from "../../src/server/monitor";

export default async () => {
  await schedule();
};

export const config = { schedule: "*/5 * * * *" };
