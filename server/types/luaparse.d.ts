declare module 'luaparse' {
  interface ParseOptions {
    luaVersion?: '5.1' | '5.2' | '5.3' | 'LuaJIT';
    locations?: boolean;
    scope?: boolean;
    comments?: boolean;
  }
  const luaparse: { parse(code: string, options?: ParseOptions): unknown };
  export default luaparse;
}
