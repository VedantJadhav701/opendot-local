export type McpPreset = {
  id: string;
  name: string;
  description: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  authType: "none" | "token" | "basic";
  authHelp?: string;
  authUrl?: string;
  defaultHeaders?: Record<string, string>;
  defaultEnv?: Record<string, string>;
  keywords: string[];
};

export const MCP_PRESETS: McpPreset[] = [
  {
    id: "filesystem",
    name: "Filesystem",
    description: "Local file tools limited to approved project directories.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    authType: "none",
    keywords: ["filesystem", "files", "folder"],
  },
];
