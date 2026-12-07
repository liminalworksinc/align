import { MIGRATIONS_01_15 } from "./m01-m15.mts";
import { MIGRATIONS_16_30 } from "./m16-m30.mts";
import { MIGRATIONS_31_38 } from "./m31-m38.mts";

// All forward-only domain schema migrations (PRAGMA user_version 1..38).
export const MIGRATIONS: string[] = [
  ...MIGRATIONS_01_15,
  ...MIGRATIONS_16_30,
  ...MIGRATIONS_31_38,
];
