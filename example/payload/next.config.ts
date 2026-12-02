import { withPayload } from "@payloadcms/next/withPayload";
import { resolve } from "node:path";
import type { NextConfig } from "next";
const config: NextConfig = { turbopack: { root: resolve(process.cwd(), "../..") } };
export default withPayload(config);
