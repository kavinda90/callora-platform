import { z } from "zod";

/** Text that later appears in our emails and pages: short, on one line, without a link. */
export const displayName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((s) => !/[\u0000-\u001f\u007f\u2028\u2029]|:\/\/|www\./i.test(s));
