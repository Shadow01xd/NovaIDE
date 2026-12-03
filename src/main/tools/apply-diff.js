const fs = require('fs');
const path = require('path');
const diff = require('diff');
const { validateHtmlEdit } = require('./html-edit-guard.cjs');

/**
 * Apply a unified diff to a file.
 * @param {string} filePath Absolute path to the file.
 * @param {string} diffText Unified diff content.
 * @returns {Object} { success: boolean, content?: string, error?: string }
 */
function applyUnifiedDiff(filePath, diffText) {
  try {
    if (!fs.existsSync(filePath)) {
      return { success: false, error: `File not found: ${filePath}` };
    }

    const currentContent = fs.readFileSync(filePath, 'utf-8');
    
    if (typeof diffText !== 'string' || !diffText.trim()) {
      return { success: false, error: 'The unified diff is empty or invalid.' };
    }

    // parsePatch validates hunk line counts. Never apply only the first file
    // of a multi-file response: each tracked tool call owns one explicit file.
    const patches = diff.parsePatch(diffText);
    if (patches.length !== 1) {
      return { success: false, error: 'apply_diff requires exactly one file patch. Split multiple files into separate tool calls.' };
    }
    const patch = patches[0];
    const headerPath = value => typeof value === 'string' ? value.replace(/\\/g, '/').replace(/^[ab]\//, '') : null;
    const before = headerPath(patch.oldFileName), after = headerPath(patch.newFileName);
    const windows = process.platform === 'win32' || /^[a-z]:[\\/]/i.test(filePath);
    const compare = value => windows ? value.toLowerCase() : value;
    if (!before || !after || before === '/dev/null' || after === '/dev/null' || compare(before) !== compare(after)
      || compare(path.posix.basename(after)) !== compare(path.basename(filePath))) {
      return { success: false, error: 'The unified diff headers must identify the same existing target file. Use create_file or move_file for other operations.' };
    }
    if (!patch.hunks.length || !patch.hunks.some(hunk => hunk.lines.some(line => line[0] === '+' || line[0] === '-'))) {
      return { success: false, error: 'The unified diff contains no changes.' };
    }

    // Exact matching still permits safe line-number drift. Fuzzy context can
    // conceal a stale read and must never be used to force an agent edit.
    const newContent = diff.applyPatch(currentContent, patch, { fuzzFactor: 0 });

    if (newContent === false) {
      return {
        success: false,
        error: 'Failed to apply patch. The diff context lines do not match the file content.'
      };
    }

    if (newContent === currentContent) {
      return { success: false, error: 'The unified diff did not change the file.' };
    }

    validateHtmlEdit(filePath, currentContent, newContent);
    fs.writeFileSync(filePath, newContent, 'utf-8');
    return { success: true, content: newContent };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

module.exports = { applyUnifiedDiff };
