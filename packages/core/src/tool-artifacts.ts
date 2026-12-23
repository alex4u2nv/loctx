// https://api.github.com/repos/ast-grep/ast-grep/releases/tags/0.51.4
export const AST_GREP_VERSION = "0.51.4";

interface AstGrepAsset {
  readonly filename: string;
  readonly sha256: string;
}

export const AST_GREP_ASSETS: Readonly<Partial<Record<string, AstGrepAsset>>> = {
  "darwin-arm64": {
    filename: "app-aarch64-apple-darwin.zip",
    sha256: "84f40ecf1732d4c3adf62a1a5e4b4d02f825f05cf82acdfcd71a85e7100fea2c",
  },
  "darwin-x64": {
    filename: "app-x86_64-apple-darwin.zip",
    sha256: "ac58607739258f84bcfa3ca1dac5cfff91f264135a9ade70893f4d2bae826ff3",
  },
  "linux-x64": {
    filename: "app-x86_64-unknown-linux-gnu.zip",
    sha256: "d45e3e09868fe7feda84a8d3ea507529c651b5a251e4a39b628a4030180b02e1",
  },
  "linux-arm64": {
    filename: "app-aarch64-unknown-linux-gnu.zip",
    sha256: "f69f77886e2facaf1ef953566f2dc50cbdc8a6ee0f491d77bbb213443fc7113b",
  },
  "win32-x64": {
    filename: "app-x86_64-pc-windows-msvc.zip",
    sha256: "815abb95d923b4468dc5cae419b8e5af337de2622711cff51545539294114295",
  },
};
