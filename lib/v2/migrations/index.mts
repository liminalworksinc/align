import { MIGRATIONS_01_15 } from "./m01-m15.mts";
import { MIGRATIONS_16_30 } from "./m16-m30.mts";
import { MIGRATIONS_31_38 } from "./m31-m38.mts";
import { MIGRATION_39 } from "./m39.mts";
import { MIGRATION_40 } from "./m40.mts";
import { MIGRATION_41 } from "./m41.mts";
import { MIGRATION_42 } from "./m42.mts";
import { MIGRATION_43 } from "./m43.mts";
import { MIGRATION_44 } from "./m44.mts";
import { MIGRATION_45 } from "./m45.mts";
import { MIGRATION_46 } from "./m46.mts";

// All forward-only domain schema migrations (PRAGMA user_version 1..46).
export const MIGRATIONS: string[] = [
  ...MIGRATIONS_01_15,
  ...MIGRATIONS_16_30,
  ...MIGRATIONS_31_38,
  MIGRATION_39,
  MIGRATION_40,
  MIGRATION_41,
  MIGRATION_42,
  MIGRATION_43,
  MIGRATION_44,
  MIGRATION_45,
  MIGRATION_46,
];
