import { parseCompilerDiagnostics, summarizeDiagnostics } from '../../services/CompilerDiagnostics';

/**
 * 编译输出解析：把 gcc / MinGW / CMake / SCons 的原文收敛成结构化诊断。
 *
 * 样本取自两个引擎的真实构建形态：HoneyGUI 走 SCons + MinGW，LVGL 走 CMake + make。
 */

describe('parseCompilerDiagnostics', () => {
  it('parses a GNU-style error with line and column', () => {
    const result = parseCompilerDiagnostics([
      "../src/main.c:12:34: error: 'gui_init' undeclared (first use in this function)",
    ]);

    expect(result).toEqual([
      { severity: 'error', file: '../src/main.c', line: 12, column: 34, message: "'gui_init' undeclared (first use in this function)" },
    ]);
  });

  it('parses an error without a column', () => {
    const result = parseCompilerDiagnostics(['src/render.c:88: error: expected ;']);

    expect(result[0]).toMatchObject({ severity: 'error', file: 'src/render.c', line: 88, message: 'expected ;' });
    expect(result[0].column).toBeUndefined();
  });

  it('handles Windows drive letters without mistaking them for line separators', () => {
    const result = parseCompilerDiagnostics([
      'C:\\proj\\src\\main.c:12:5: error: expected expression',
    ]);

    expect(result[0]).toMatchObject({ file: 'C:/proj/src/main.c', line: 12, column: 5 });
  });

  it('rewrites absolute paths under the project root to project-relative ones', () => {
    const result = parseCompilerDiagnostics(
      ['E:\\BT_Project\\HoneyDesigner\\src\\main.c:7:1: warning: unused variable'],
      'E:\\BT_Project\\HoneyDesigner',
    );

    expect(result[0]).toMatchObject({ file: 'src/main.c', severity: 'warning', line: 7 });
  });

  it('keeps warnings and notes as separate severities', () => {
    const result = parseCompilerDiagnostics([
      'main.c:3:1: warning: unused parameter',
      'main.c:4:1: note: declared here',
    ]);

    expect(result.map(d => d.severity)).toEqual(['warning', 'note']);
  });

  it('parses a linker undefined reference', () => {
    const result = parseCompilerDiagnostics([
      "CMakeFiles/app.dir/objects.a(main.c.obj):main.c:(.text+0x1a): undefined reference to 'gui_init'",
    ]);

    expect(result).toEqual([{ severity: 'error', message: "undefined reference to 'gui_init'" }]);
  });

  it('parses a duplicate symbol from the linker', () => {
    const result = parseCompilerDiagnostics([
      "build/main.o:main.c:(.data+0x0): multiple definition of 'lbl_title'",
    ]);

    expect(result[0]).toMatchObject({ severity: 'error', message: "multiple definition of 'lbl_title'" });
  });

  it('keeps the SCons failure summary', () => {
    const result = parseCompilerDiagnostics(['scons: *** [build\\app.exe] Error 1']);

    expect(result[0]).toMatchObject({ severity: 'error' });
    expect(result[0].message).toContain('Error 1');
  });

  it('keeps unlocated errors such as collect2', () => {
    const result = parseCompilerDiagnostics(['collect2.exe: error: ld returned 1 exit status']);

    expect(result).toEqual([{ severity: 'error', message: 'collect2.exe: error: ld returned 1 exit status' }]);
  });

  it('drops context lines and source excerpts', () => {
    const result = parseCompilerDiagnostics([
      'In file included from ../src/main.c:3:0:',
      '../src/gui.h:9:5: error: unknown type name',
      '    9 |     gui_obj_t *root;',
      '      |     ^~~~~~~~~',
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].message).toBe('unknown type name');
  });

  it('ignores build noise that mentions no error', () => {
    const result = parseCompilerDiagnostics([
      'scons: Reading SConscript files ...',
      'CC build/main.o',
      'LINK build/app.exe',
    ]);

    expect(result).toEqual([]);
  });

  it('deduplicates the same diagnostic repeated by the compiler', () => {
    const line = 'main.c:12:3: error: expected ;';
    expect(parseCompilerDiagnostics([line, line, line])).toHaveLength(1);
  });

  it('summarizes errors and warnings', () => {
    const result = parseCompilerDiagnostics([
      'a.c:1:1: error: e1',
      'a.c:2:1: warning: w1',
      'a.c:3:1: warning: w2',
    ]);

    expect(summarizeDiagnostics(result)).toEqual({ errors: 1, warnings: 2 });
  });
});
