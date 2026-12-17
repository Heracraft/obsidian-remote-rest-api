import {
  CompiledPolicy,
  enforcePolicyCeiling,
  formatPolicySpec,
  matchVaultGlob,
  parseScopeString,
  patternIsSubsetOf,
  PolicyCeilingError,
  PolicyParseError,
} from "./policy";

describe("matchVaultGlob", () => {
  test("matches exact paths, single-segment wildcards, and recursive globs", () => {
    expect(matchVaultGlob("**", "a.md")).toBe(true);
    expect(matchVaultGlob("**", "Work/Sub/a.md")).toBe(true);
    expect(matchVaultGlob("Work/**", "Work/a.md")).toBe(true);
    expect(matchVaultGlob("Work/**", "Work/Sub/Deep/a.md")).toBe(true);
    expect(matchVaultGlob("Work/**", "Work")).toBe(false);
    expect(matchVaultGlob("Work/**", "Work2/a.md")).toBe(false);
    expect(matchVaultGlob("Work/*.md", "Work/a.md")).toBe(true);
    expect(matchVaultGlob("Work/*.md", "Work/Sub/a.md")).toBe(false);
    expect(matchVaultGlob("Work/", "Work/a.md")).toBe(true);
    expect(matchVaultGlob("Notes/202?-??-??.md", "Notes/2026-12-17.md")).toBe(true);
    expect(matchVaultGlob("Notes/202?-??-??.md", "Notes/2026-12-1.md")).toBe(false);
  });

  test("rejects traversal and NUL bytes", () => {
    expect(matchVaultGlob("**", "../secret.md")).toBe(false);
    expect(matchVaultGlob("Work/**", "Work/../Private/a.md")).toBe(false);
    expect(matchVaultGlob("Work/**", "Work/a\0.md")).toBe(false);
  });
});

describe("parseScopeString & CompiledPolicy", () => {
  test("parses presets, folder scopes, individual verbs, and deny rules", () => {
    const spec = parseScopeString("read:Work/**,write:Work/Drafts/**,!Work/Private/**");
    const policy = new CompiledPolicy(spec);

    expect(policy.can("read", "Work/Plan.md")).toBe(true);
    expect(policy.can("write", "Work/Plan.md")).toBe(false);
    expect(policy.can("write", "Work/Drafts/Spec.md")).toBe(true);
    expect(policy.can("append", "Work/Drafts/Spec.md")).toBe(true); // write implies append
    expect(policy.can("delete", "Work/Drafts/Spec.md")).toBe(false);
    expect(policy.can("read", "Work/Private/Salary.md")).toBe(false); // deny wins
    expect(policy.can("read", "Private/Diary.md")).toBe(false);
  });

  test("supports space-separated OAuth scopes and presets", () => {
    const editor = new CompiledPolicy(parseScopeString("editor:Projects/"));
    expect(editor.can("read", "Projects/A/note.md")).toBe(true);
    expect(editor.can("write", "Projects/A/note.md")).toBe(true);
    expect(editor.can("move", "Projects/A/note.md")).toBe(true);
    expect(editor.can("delete", "Projects/A/note.md")).toBe(false);
    expect(editor.can("events", "Projects/A/note.md")).toBe(false);

    const spaceSeparated = new CompiledPolicy(
      parseScopeString("read:Work/** append:Inbox/** !Work/Secret/**"),
    );
    expect(spaceSeparated.can("append", "Inbox/voice.md")).toBe(true);
    expect(spaceSeparated.can("read", "Inbox/voice.md")).toBe(false);
    expect(spaceSeparated.can("write", "Inbox/voice.md")).toBe(false);
    expect(spaceSeparated.can("read", "Work/Secret/x.md")).toBe(false);
  });

  test("enforces symlink realpath inside scope and refuses outside-vault realpath", () => {
    const policy = new CompiledPolicy(parseScopeString("read:Work/**"));
    expect(policy.can("read", "Work/link.md", "Work/real.md")).toBe(true);
    expect(policy.can("read", "Work/link.md", "Private/secret.md")).toBe(false);
    expect(policy.can("read", "Work/link.md", null)).toBe(false);
  });

  test("computes ancestor directory listability accurately", () => {
    const policy = new CompiledPolicy(
      parseScopeString("read:Work/ProjectA/**,!Work/ProjectA/Secrets/**"),
    );
    expect(policy.canListDirectory("")).toBe(true);
    expect(policy.canListDirectory("Work")).toBe(true);
    expect(policy.canListDirectory("Work/ProjectA")).toBe(true);
    expect(policy.canListDirectory("Work/ProjectA/Docs")).toBe(true);
    expect(policy.canListDirectory("Work/ProjectA/Secrets")).toBe(false);
    expect(policy.canListDirectory("Work/ProjectB")).toBe(false);
    expect(policy.canListDirectory("Private")).toBe(false);
  });

  test("rejects invalid scope syntax", () => {
    expect(() => parseScopeString("")).toThrow(PolicyParseError);
    expect(() => parseScopeString("bogus:Work/**")).toThrow(PolicyParseError);
    expect(() => parseScopeString("!Work/**")).toThrow(PolicyParseError);
    expect(() => parseScopeString("read:../Private/**")).toThrow(PolicyParseError);
    expect(() => parseScopeString("tokens:manage:Work/**")).toThrow(PolicyParseError);
  });
});

describe("enforcePolicyCeiling", () => {
  test("allows narrowed scopes and inherits issuer deny rules", () => {
    const ceiling = parseScopeString("editor:Work/**,!Work/Private/**");
    const requested = parseScopeString("read:Work/ProjectA/**,write:Work/ProjectA/Drafts/**");
    const effective = enforcePolicyCeiling(requested, ceiling);
    expect(formatPolicySpec(effective)).toContain("!Work/Private/**");

    const compiled = new CompiledPolicy(effective);
    expect(compiled.can("read", "Work/ProjectA/Doc.md")).toBe(true);
    expect(compiled.can("write", "Work/ProjectA/Drafts/Doc.md")).toBe(true);
    expect(compiled.can("read", "Work/Private/Doc.md")).toBe(false);
  });

  test("rejects wider paths, ungranted capabilities, and tokens:manage escalation", () => {
    const ceiling = parseScopeString("read:Work/**,write:Inbox/**");
    expect(() => enforcePolicyCeiling(parseScopeString("read:**"), ceiling)).toThrow(
      PolicyCeilingError,
    );
    expect(() => enforcePolicyCeiling(parseScopeString("write:Work/**"), ceiling)).toThrow(
      PolicyCeilingError,
    );
    expect(() => enforcePolicyCeiling(parseScopeString("delete:Inbox/**"), ceiling)).toThrow(
      PolicyCeilingError,
    );
    expect(() => enforcePolicyCeiling(parseScopeString("tokens:manage"), ceiling)).toThrow(
      PolicyCeilingError,
    );
  });

  test("patternIsSubsetOf verifies safe containment", () => {
    expect(patternIsSubsetOf("Work/A/**", "Work/**")).toBe(true);
    expect(patternIsSubsetOf("Work/A/doc.md", "Work/**")).toBe(true);
    expect(patternIsSubsetOf("Work/*.md", "Work/**")).toBe(true);
    expect(patternIsSubsetOf("Work/**", "Work/A/**")).toBe(false);
    expect(patternIsSubsetOf("Other/**", "Work/**")).toBe(false);
  });
});
