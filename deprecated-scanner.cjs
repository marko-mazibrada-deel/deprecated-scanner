#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

class SmartDeprecatedScanner {
  constructor(targetDir, options = {}) {
    this.targetDir = path.resolve(targetDir);
    this.projectRoot = this.findProjectRoot();
    this.options = {
      verbose: options.verbose || false,
      ...options,
    };

    // Step 1 results: files containing @deprecated
    this.deprecatedFiles = new Map(); // filepath -> {declarations: [], reason: string}

    // Step 2 results: imports and usages in target
    this.deprecatedImports = []; // files in target that import deprecated files
    this.deprecatedUsages = []; // actual usage of deprecated items

    this.fileExtensions = ['.ts', '.tsx', '.js', '.jsx'];
    this.scannedFiles = 0;
    this.pathMappings = new Map();
    this.tsConfigPath = this.findTsConfig();
  }

  findProjectRoot() {
    let currentDir = this.targetDir;
    let attempts = 0;
    while (currentDir !== path.dirname(currentDir) && attempts < 10) {
      if (
        fs.existsSync(path.join(currentDir, 'package.json')) ||
        fs.existsSync(path.join(currentDir, 'tsconfig.json'))
      ) {
        return currentDir;
      }
      currentDir = path.dirname(currentDir);
      attempts++;
    }
    return this.targetDir;
  }

  findTsConfig() {
    const tsConfigPath = path.join(this.projectRoot, 'tsconfig.json');
    return fs.existsSync(tsConfigPath) ? tsConfigPath : null;
  }

  setupPathMappings() {
    if (!this.tsConfigPath) return;

    try {
      const configContent = fs.readFileSync(this.tsConfigPath, 'utf8');
      // Remove comments from JSON (simple approach)
      const cleanJson = configContent.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      const config = JSON.parse(cleanJson);

      const compilerOptions = config.compilerOptions || {};
      const { baseUrl, paths } = compilerOptions;

      if (baseUrl && paths) {
        const baseUrlPath = path.resolve(path.dirname(this.tsConfigPath), baseUrl);

        for (const [alias, mappings] of Object.entries(paths)) {
          const cleanAlias = alias.replace('/*', '');
          const firstMapping = mappings[0].replace('/*', '');
          const resolvedPath = path.resolve(baseUrlPath, firstMapping);
          this.pathMappings.set(cleanAlias, resolvedPath);
        }
      }
    } catch (error) {
      if (this.options.verbose) {
        console.log('Could not parse tsconfig.json:', error.message);
      }
    }
  }

  run() {
    console.log('🔍 SMART DEPRECATED SCANNER');
    console.log('='.repeat(50));
    console.log(`📁 Target directory: ${path.relative(process.cwd(), this.targetDir)}`);
    console.log(`🏠 Project root: ${path.relative(process.cwd(), this.projectRoot)}`);
    console.log(`📄 tsconfig.json: ${this.tsConfigPath ? '✅ Found' : '❌ Not found'}`);

    if (!fs.existsSync(this.targetDir)) {
      console.error(`❌ Target directory not found: ${this.targetDir}`);
      process.exit(1);
    }

    this.setupPathMappings();

    if (this.options.verbose && this.pathMappings.size > 0) {
      console.log('\n📍 Path mappings:');
      for (const [alias, resolvedPath] of this.pathMappings) {
        console.log(`   ${alias} → ${path.relative(this.projectRoot, resolvedPath)}`);
      }
    }

    // Step 1: Find ALL files with @deprecated flags
    console.log('\n🔍 STEP 1: Finding all files with @deprecated flags...');
    this.findAllDeprecatedFiles();

    // Step 2: Find imports of those files in target directory
    console.log('\n🔍 STEP 2: Scanning target for imports of deprecated files...');
    this.findDeprecatedImportsInTarget();

    this.generateReport();
  }

  findAllDeprecatedFiles() {
    const allFiles = this.getAllFilesInProject();
    console.log(`📊 Scanning ${allFiles.length} files across entire project...`);

    let filesWithDeprecated = 0;

    for (const file of allFiles) {
      const deprecatedInfo = this.analyzeFileForDeprecated(file);
      if (deprecatedInfo) {
        this.deprecatedFiles.set(file, deprecatedInfo);
        filesWithDeprecated++;

        if (this.options.verbose) {
          const relativePath = path.relative(this.projectRoot, file);
          console.log(`   ⚠️  ${relativePath} (${deprecatedInfo.declarations.length} deprecated items)`);
          deprecatedInfo.declarations.forEach((decl) => {
            console.log(`      - ${decl.name} (${decl.type}) - ${decl.reason}`);
          });
        }
      }
      this.scannedFiles++;
    }

    console.log(`✅ Found ${filesWithDeprecated} files containing @deprecated declarations`);
    console.log(
      `📋 Total deprecated items: ${Array.from(this.deprecatedFiles.values()).reduce((sum, info) => sum + info.declarations.length, 0)}`
    );
  }

  getAllFilesInProject() {
    const files = [];

    const scanDir = (dir, maxDepth = 5) => {
      if (maxDepth <= 0) return;

      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);

          if (entry.isDirectory()) {
            if (!this.shouldSkipDirectory(entry.name)) {
              scanDir(fullPath, maxDepth - 1);
            }
          } else if (entry.isFile() && this.isValidFile(entry.name)) {
            files.push(fullPath);
          }
        }
      } catch (error) {
        // Ignore permission errors
      }
    };

    scanDir(this.projectRoot);
    return files.slice(0, 5000); // Reasonable limit
  }

  analyzeFileForDeprecated(filePath) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');

      // Quick check - if no @deprecated, skip
      if (!content.includes('@deprecated')) {
        return null;
      }

      const lines = content.split('\n');
      const declarations = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (line.includes('@deprecated')) {
          const reason = this.extractDeprecationReason(line, lines, i);
          const declaration = this.findNextDeclaration(lines, i);

          if (declaration) {
            declarations.push({
              name: declaration.name,
              type: declaration.type,
              line: declaration.line + 1,
              reason: reason,
            });
          }
        }
      }

      if (declarations.length > 0) {
        return { declarations };
      }

      return null;
    } catch (error) {
      return null;
    }
  }

  extractDeprecationReason(line, lines, lineIndex) {
    let reason = '';

    // Single line @deprecated
    const singleLineMatch = line.match(/@deprecated\s*(.+)/);
    if (singleLineMatch) {
      reason = singleLineMatch[1].trim();
    }

    // Multi-line JSDoc
    if (!reason) {
      for (let i = lineIndex; i < Math.min(lineIndex + 5, lines.length); i++) {
        const nextLine = lines[i];
        if (nextLine.includes('@deprecated')) {
          const match = nextLine.match(/@deprecated\s*(.+)/);
          if (match) reason = match[1].trim();
        }
        if (nextLine.includes('*/')) break;
        if (reason && nextLine.trim().startsWith('*') && !nextLine.includes('@')) {
          const additionalText = nextLine.replace(/^\s*\*\s*/, '').trim();
          if (additionalText && !additionalText.startsWith('/')) {
            reason += ' ' + additionalText;
          }
        }
      }
    }

    return reason || 'No reason provided';
  }

  findNextDeclaration(lines, startIndex) {
    for (let i = startIndex + 1; i < Math.min(startIndex + 10, lines.length); i++) {
      const line = lines[i].trim();

      if (!line || line.startsWith('//') || line.startsWith('*') || line === '*/') {
        continue;
      }

      const patterns = [
        { pattern: /export\s+(?:const|let|var)\s+(\w+)/, type: 'variable' },
        { pattern: /(?:const|let|var)\s+(\w+)\s*=/, type: 'variable' },
        { pattern: /export\s+(?:async\s+)?function\s+(\w+)/, type: 'function' },
        { pattern: /(?:async\s+)?function\s+(\w+)/, type: 'function' },
        { pattern: /export\s+class\s+(\w+)/, type: 'class' },
        { pattern: /class\s+(\w+)/, type: 'class' },
        { pattern: /export\s+interface\s+(\w+)/, type: 'interface' },
        { pattern: /interface\s+(\w+)/, type: 'interface' },
        { pattern: /export\s+type\s+(\w+)/, type: 'type' },
        { pattern: /type\s+(\w+)\s*=/, type: 'type' },
        { pattern: /export\s+enum\s+(\w+)/, type: 'enum' },
        { pattern: /enum\s+(\w+)/, type: 'enum' },
      ];

      for (const { pattern, type } of patterns) {
        const match = line.match(pattern);
        if (match && match[1]) {
          return { name: match[1], line: i, type: type };
        }
      }
    }
    return null;
  }

  findDeprecatedImportsInTarget() {
    const targetFiles = this.getAllFilesInDirectory(this.targetDir);
    console.log(`📊 Scanning ${targetFiles.length} files in target directory...`);

    // Create lookup maps for faster searching
    const deprecatedFilesByPath = new Map();
    const deprecatedItemsByName = new Map();

    for (const [filePath, info] of this.deprecatedFiles) {
      deprecatedFilesByPath.set(filePath, info);
      for (const decl of info.declarations) {
        deprecatedItemsByName.set(decl.name, { filePath, declaration: decl });
      }
    }

    let filesWithDeprecatedImports = 0;

    for (const file of targetFiles) {
      const imports = this.analyzeFileForImports(file);
      let foundDeprecatedInFile = false;

      for (const importInfo of imports) {
        const resolvedPath = this.resolveImportPath(importInfo.from, file);

        // Check if this import is from a deprecated file
        if (resolvedPath && deprecatedFilesByPath.has(resolvedPath)) {
          const deprecatedInfo = deprecatedFilesByPath.get(resolvedPath);

          this.deprecatedImports.push({
            file: file,
            line: importInfo.line,
            importPath: importInfo.from,
            resolvedPath: resolvedPath,
            importedNames: importInfo.names,
            context: importInfo.context,
            deprecatedDeclarations: deprecatedInfo.declarations,
          });

          foundDeprecatedInFile = true;

          if (this.options.verbose) {
            const relativeFile = path.relative(this.projectRoot, file);
            const relativeDeprecated = path.relative(this.projectRoot, resolvedPath);
            console.log(`   📥 ${relativeFile}:${importInfo.line} imports from ${relativeDeprecated}`);
            console.log(`      Names: ${importInfo.names.join(', ')}`);
          }
        }

        // Also check if imported names match deprecated items (for cases where path resolution fails)
        for (const name of importInfo.names) {
          if (deprecatedItemsByName.has(name)) {
            const deprecatedItem = deprecatedItemsByName.get(name);

            this.deprecatedUsages.push({
              file: file,
              line: importInfo.line,
              itemName: name,
              importPath: importInfo.from,
              deprecatedFile: deprecatedItem.filePath,
              declaration: deprecatedItem.declaration,
              context: importInfo.context,
              type: 'import',
            });

            foundDeprecatedInFile = true;
          }
        }
      }

      // Also scan for usage of deprecated items in the file content
      this.findUsagesInFile(file, deprecatedItemsByName);

      if (foundDeprecatedInFile) {
        filesWithDeprecatedImports++;
      }
    }

    console.log(`✅ Found deprecated imports in ${filesWithDeprecatedImports} files`);
  }

  getAllFilesInDirectory(dir) {
    const files = [];

    const scanDir = (currentDir) => {
      try {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(currentDir, entry.name);

          if (entry.isDirectory() && !this.shouldSkipDirectory(entry.name)) {
            scanDir(fullPath);
          } else if (entry.isFile() && this.isValidFile(entry.name)) {
            files.push(fullPath);
          }
        }
      } catch (error) {
        // Ignore permission errors
      }
    };

    scanDir(dir);
    return files;
  }

  analyzeFileForImports(filePath) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.split('\n');
      const imports = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const importInfo = this.parseImportLine(line, i + 1);
        if (importInfo) {
          imports.push(importInfo);
        }
      }

      return imports;
    } catch (error) {
      return [];
    }
  }

  parseImportLine(line, lineNumber) {
    const importPatterns = [
      // Named imports: import { a, b, c as d } from 'module'
      /import\s*\{\s*([^}]+)\s*\}\s*from\s*['"]([^'"]+)['"]/,
      // Default import: import name from 'module'
      /import\s+(\w+)\s+from\s*['"]([^'"]+)['"]/,
      // Namespace import: import * as name from 'module'
      /import\s*\*\s*as\s+(\w+)\s+from\s*['"]([^'"]+)['"]/,
      // Mixed import: import defaultName, { named } from 'module'
      /import\s+(\w+)\s*,\s*\{\s*([^}]+)\s*\}\s*from\s*['"]([^'"]+)['"]/,
    ];

    for (let patternIndex = 0; patternIndex < importPatterns.length; patternIndex++) {
      const pattern = importPatterns[patternIndex];
      const match = line.match(pattern);

      if (match) {
        let names = [];
        let fromPath = '';

        if (patternIndex === 0) {
          // Named imports
          names = match[1].split(',').map((imp) => {
            const trimmed = imp.trim();
            return trimmed.split(/\s+as\s+/)[0].trim();
          });
          fromPath = match[2];
        } else if (patternIndex === 1 || patternIndex === 2) {
          // Default or namespace import
          names = [match[1]];
          fromPath = match[2];
        } else if (patternIndex === 3) {
          // Mixed import
          names = [match[1]]; // default import
          const namedImports = match[2].split(',').map((imp) => {
            const trimmed = imp.trim();
            return trimmed.split(/\s+as\s+/)[0].trim();
          });
          names = names.concat(namedImports);
          fromPath = match[3];
        }

        return {
          names: names,
          from: fromPath,
          line: lineNumber,
          context: line.trim(),
        };
      }
    }

    return null;
  }

  resolveImportPath(importPath, fromFile) {
    // Handle relative imports
    if (importPath.startsWith('./') || importPath.startsWith('../')) {
      const resolved = path.resolve(path.dirname(fromFile), importPath);
      return this.findActualFile(resolved);
    }

    // Handle path mappings (like @/hooks/useUserStore)
    for (const [alias, resolvedPath] of this.pathMappings) {
      if (importPath.startsWith(alias + '/')) {
        const relativePath = importPath.substring(alias.length + 1);
        const fullPath = path.join(resolvedPath, relativePath);
        return this.findActualFile(fullPath);
      } else if (importPath === alias) {
        return this.findActualFile(resolvedPath);
      }
    }

    // Handle absolute imports from common directories
    const possibleBasePaths = [
      path.join(this.projectRoot, 'src'),
      path.join(this.projectRoot, 'app/src'),
      path.join(this.projectRoot, 'app'),
      this.projectRoot,
    ];

    for (const basePath of possibleBasePaths) {
      const fullPath = path.join(basePath, importPath);
      const actualFile = this.findActualFile(fullPath);
      if (actualFile) {
        return actualFile;
      }
    }

    return null;
  }

  findActualFile(basePath) {
    // Try with extensions
    for (const ext of this.fileExtensions) {
      const withExt = basePath + ext;
      if (fs.existsSync(withExt)) {
        return withExt;
      }
    }

    // Try index files
    for (const ext of this.fileExtensions) {
      const indexFile = path.join(basePath, 'index' + ext);
      if (fs.existsSync(indexFile)) {
        return indexFile;
      }
    }

    return null;
  }

  findUsagesInFile(filePath, deprecatedItemsByName) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Skip import lines and comments
        if (line.trim().startsWith('import ') || line.trim().startsWith('//') || line.trim().startsWith('*')) {
          continue;
        }

        for (const [itemName, deprecatedItem] of deprecatedItemsByName) {
          const regex = new RegExp(`\\b${itemName}\\b`);
          if (regex.test(line)) {
            this.deprecatedUsages.push({
              file: filePath,
              line: i + 1,
              itemName: itemName,
              deprecatedFile: deprecatedItem.filePath,
              declaration: deprecatedItem.declaration,
              context: line.trim(),
              type: 'usage',
            });
          }
        }
      }
    } catch (error) {
      // Ignore file read errors
    }
  }

  shouldSkipDirectory(dirName) {
    const skipDirs = [
      'node_modules',
      '.git',
      'dist',
      'build',
      'coverage',
      '.next',
      '.cache',
      'tmp',
      'temp',
      'logs',
      '.vscode',
      '.idea',
    ];
    return skipDirs.includes(dirName);
  }

  isValidFile(fileName) {
    return this.fileExtensions.some((ext) => fileName.endsWith(ext));
  }

  generateReport() {
    console.log('\n' + '='.repeat(60));
    console.log('🔍 SMART DEPRECATED SCANNER REPORT');
    console.log('='.repeat(60));
    console.log(`📁 Target: ${path.relative(this.projectRoot, this.targetDir)}`);
    console.log(`📊 Files scanned: ${this.scannedFiles}`);
    console.log(`⚠️  Deprecated files found: ${this.deprecatedFiles.size}`);
    console.log(`📥 Deprecated imports in target: ${this.deprecatedImports.length}`);
    console.log(`🔗 Deprecated usages in target: ${this.deprecatedUsages.length}`);

    if (this.deprecatedFiles.size === 0) {
      console.log('\n❌ No files with @deprecated declarations found in the project.');
      return;
    }

    // Show deprecated files found
    if (this.options.verbose || this.deprecatedFiles.size <= 10) {
      console.log('\n📋 DEPRECATED FILES FOUND:');
      let index = 1;
      for (const [filePath, info] of this.deprecatedFiles) {
        const relativePath = path.relative(this.projectRoot, filePath);
        console.log(`\n${index}. 📄 ${relativePath}`);
        for (const decl of info.declarations) {
          console.log(`   ⚠️  ${decl.name} (${decl.type}) - Line ${decl.line}`);
          console.log(`      💬 ${decl.reason}`);
        }
        index++;
      }
    }

    // Show imports in target
    if (this.deprecatedImports.length > 0) {
      console.log('\n📥 DEPRECATED IMPORTS IN TARGET:');
      for (let i = 0; i < this.deprecatedImports.length; i++) {
        const imp = this.deprecatedImports[i];
        const relativeFile = path.relative(this.projectRoot, imp.file);
        const relativeDeprecated = path.relative(this.projectRoot, imp.resolvedPath);

        console.log(`\n${i + 1}. 📄 ${relativeFile}:${imp.line}`);
        console.log(`   📥 import from: ${imp.importPath}`);
        console.log(`   📍 resolves to: ${relativeDeprecated}`);
        console.log(`   🏷️  imported names: ${imp.importedNames.join(', ')}`);
        console.log(`   📝 ${imp.context}`);

        console.log(`   ⚠️  deprecated items in this file:`);
        for (const decl of imp.deprecatedDeclarations) {
          console.log(`      - ${decl.name} (${decl.type}): ${decl.reason}`);
        }
      }
    }

    // Show usages in target
    if (this.deprecatedUsages.length > 0) {
      console.log('\n🔗 DEPRECATED USAGES IN TARGET:');
      for (let i = 0; i < this.deprecatedUsages.length; i++) {
        const usage = this.deprecatedUsages[i];
        const relativeFile = path.relative(this.projectRoot, usage.file);
        const relativeDeprecated = path.relative(this.projectRoot, usage.deprecatedFile);

        console.log(`\n${i + 1}. 📄 ${relativeFile}:${usage.line}`);
        console.log(`   🔗 uses: ${usage.itemName} (${usage.type})`);
        console.log(`   📍 from: ${relativeDeprecated}`);
        console.log(`   💬 reason: ${usage.declaration.reason}`);
        console.log(`   📝 ${usage.context}`);
      }
    }

    // Summary
    const totalIssues = this.deprecatedImports.length + this.deprecatedUsages.length;
    console.log(`\n📈 SUMMARY:`);
    console.log(`   • ${this.deprecatedFiles.size} files contain deprecated declarations`);
    console.log(`   • ${totalIssues} deprecated items found in target directory`);

    if (totalIssues > 0) {
      console.log(`   • 🚨 ${totalIssues} items need to be updated in target directory`);
    } else {
      console.log(`   • ✅ No deprecated items used in target directory`);
    }
  }
}

// CLI Usage
if (require.main === module) {
  const args = process.argv.slice(2);
  const targetDir = args[0];
  const verbose = args.includes('--verbose') || args.includes('-v');

  if (!targetDir || args.includes('--help') || args.includes('-h')) {
    console.log(`
🔍 Smart Deprecated Code Scanner

Usage: node deprecated-scanner.js <target-directory> [options]

Options:
  --verbose, -v     Show detailed output
  --help, -h       Show this help

Examples:
  node deprecated-scanner.js app/src/scenes/RequestChanges
  node deprecated-scanner.js src/components --verbose

How it works:
  1. 🔍 Scans ENTIRE project for files containing @deprecated flags
  2. 🎯 Scans TARGET directory for imports of those deprecated files
  3. 📊 Shows exactly what deprecated code is being used where

This approach is much more efficient and accurate!
`);
    process.exit(targetDir ? 0 : 1);
  }

  const scanner = new SmartDeprecatedScanner(targetDir, { verbose });
  scanner.run();
}

module.exports = { SmartDeprecatedScanner };
