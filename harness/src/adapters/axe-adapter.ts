/**
 * axe-core Adapter (Accessibility)
 *
 * AQBToolAdapter implementation for static HTML accessibility analysis.
 * Since axe-core typically runs in a browser, this adapter uses regex-based
 * static analysis to detect common WCAG violations in HTML content from
 * corpus samples.
 *
 * Detected violations:
 *   - Missing alt attributes on images (WCAG 1.1.1)
 *   - Missing form labels (WCAG 1.3.1)
 *   - Invalid ARIA attributes (WCAG 4.1.2)
 *   - Missing lang attribute on html element (WCAG 3.1.1)
 *   - Empty links/buttons (WCAG 2.4.4 / 4.1.2)
 *   - Heading hierarchy violations (WCAG 1.3.1)
 */

import { BaseAdapter } from './base-adapter.js';
import type { AdapterSample, Finding, Domain, Severity, DeclaredResources } from '../types.js';
import type { RawToolOutput } from './normalizer.js';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Valid ARIA attributes per WAI-ARIA 1.2 specification (commonly checked subset). */
const VALID_ARIA_ATTRIBUTES = new Set([
  'aria-activedescendant', 'aria-atomic', 'aria-autocomplete',
  'aria-braillelabel', 'aria-brailleroledescription',
  'aria-busy', 'aria-checked', 'aria-colcount', 'aria-colindex',
  'aria-colindextext', 'aria-colspan', 'aria-controls', 'aria-current',
  'aria-describedby', 'aria-description', 'aria-details', 'aria-disabled',
  'aria-dropeffect', 'aria-errormessage', 'aria-expanded', 'aria-flowto',
  'aria-grabbed', 'aria-haspopup', 'aria-hidden', 'aria-invalid',
  'aria-keyshortcuts', 'aria-label', 'aria-labelledby', 'aria-level',
  'aria-live', 'aria-modal', 'aria-multiline', 'aria-multiselectable',
  'aria-orientation', 'aria-owns', 'aria-placeholder', 'aria-posinset',
  'aria-pressed', 'aria-readonly', 'aria-relevant', 'aria-required',
  'aria-roledescription', 'aria-rowcount', 'aria-rowindex',
  'aria-rowindextext', 'aria-rowspan', 'aria-selected', 'aria-setsize',
  'aria-sort', 'aria-valuemax', 'aria-valuemin', 'aria-valuenow',
  'aria-valuetext',
]);

/** File extensions considered as HTML content. */
const HTML_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.svelte', '.vue', '.jsx', '.tsx']);

// ─── Types ──────────────────────────────────────────────────────────────────

/** Represents a raw accessibility violation before mapping to Finding. */
interface AccessibilityViolation {
  rule: string;
  wcag: string;
  severity: Severity;
  file: string;
  line: number;
  description: string;
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class AxeAdapter extends BaseAdapter {
  name = 'axe';
  version = '1.0.0';

  declareResources(): DeclaredResources {
    return { tools: [], network: false };
  }

  /**
   * Run static accessibility analysis on HTML files from the corpus sample.
   * Returns raw violations in a custom format for normalization.
   */
  async runTool(sample: AdapterSample): Promise<RawToolOutput> {
    const violations = this.analyzeAccessibility(sample);
    return {
      tool: 'axe',
      format: 'custom',
      raw: violations,
    };
  }

  /**
   * Override analyze to map accessibility violations directly to Finding[].
   */
  async analyze(sample: AdapterSample): Promise<Finding[]> {
    const violations = this.analyzeAccessibility(sample);
    return this.mapViolationsToFindings(violations);
  }

  // ─── Analysis Engine ──────────────────────────────────────────────────

  /**
   * Analyze all HTML files in a corpus sample for accessibility violations.
   * Non-HTML files are skipped.
   */
  analyzeAccessibility(sample: AdapterSample): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];

    for (const file of sample.files) {
      if (!this.isHtmlFile(file.path)) {
        continue;
      }

      violations.push(
        ...this.checkMissingAlt(file.content, file.path),
        ...this.checkMissingFormLabels(file.content, file.path),
        ...this.checkInvalidAria(file.content, file.path),
        ...this.checkMissingLang(file.content, file.path),
        ...this.checkEmptyInteractiveElements(file.content, file.path),
        ...this.checkHeadingHierarchy(file.content, file.path),
      );
    }

    return violations;
  }

  /**
   * Check for <img> elements without alt attributes.
   * WCAG 1.1.1: Non-text Content.
   */
  checkMissingAlt(
    content: string,
    filePath: string,
  ): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Match <img tags that do NOT have an alt attribute
      const imgRegex = /<img\b[^>]*>/gi;
      let match: RegExpExecArray | null;

      while ((match = imgRegex.exec(line)) !== null) {
        const imgTag = match[0];
        // Check if alt attribute is present (including alt="")
        if (!/\balt\s*=/i.test(imgTag)) {
          violations.push({
            rule: 'image-alt',
            wcag: 'WCAG 1.1.1',
            severity: 'high',
            file: filePath,
            line: i + 1,
            description: 'Image element missing alt attribute. '
              + 'Every <img> must have an alt attribute for screen readers.',
          });
        }
      }
    }

    return violations;
  }

  /**
   * Check for <input> elements without associated <label> elements.
   * WCAG 1.3.1: Info and Relationships.
   */
  checkMissingFormLabels(
    content: string,
    filePath: string,
  ): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];
    const lines = content.split('\n');

    // Collect all label "for" attributes in the document
    const labelForIds = new Set<string>();
    const labelForRegex = /<label\b[^>]*\bfor\s*=\s*["']([^"']+)["'][^>]*>/gi;
    let labelMatch: RegExpExecArray | null;
    while ((labelMatch = labelForRegex.exec(content)) !== null) {
      labelForIds.add(labelMatch[1]);
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const inputRegex = /<input\b[^>]*>/gi;
      let match: RegExpExecArray | null;

      while ((match = inputRegex.exec(line)) !== null) {
        const inputTag = match[0];

        // Skip hidden inputs and submit/button types
        if (/\btype\s*=\s*["'](hidden|submit|button|image|reset)["']/i.test(inputTag)) {
          continue;
        }

        // Check if the input has an id that matches a label[for]
        const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(inputTag);
        const inputId = idMatch ? idMatch[1] : null;

        // Check for aria-label or aria-labelledby
        const hasAriaLabel = /\baria-label\s*=/i.test(inputTag)
          || /\baria-labelledby\s*=/i.test(inputTag);

        // Check for title attribute (acceptable accessible name)
        const hasTitle = /\btitle\s*=/i.test(inputTag);

        if (!hasAriaLabel && !hasTitle && (!inputId || !labelForIds.has(inputId))) {
          violations.push({
            rule: 'label',
            wcag: 'WCAG 1.3.1',
            severity: 'high',
            file: filePath,
            line: i + 1,
            description: 'Form input element missing associated label. '
              + 'Inputs must have a <label> with matching for/id, aria-label, or aria-labelledby.',
          });
        }
      }
    }

    return violations;
  }

  /**
   * Check for invalid aria-* attributes on any element.
   * WCAG 4.1.2: Name, Role, Value.
   */
  checkInvalidAria(
    content: string,
    filePath: string,
  ): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const ariaRegex = /\b(aria-[a-z-]+)\s*=/gi;
      let match: RegExpExecArray | null;

      while ((match = ariaRegex.exec(line)) !== null) {
        const ariaAttr = match[1].toLowerCase();
        if (!VALID_ARIA_ATTRIBUTES.has(ariaAttr)) {
          violations.push({
            rule: 'aria-valid-attr',
            wcag: 'WCAG 4.1.2',
            severity: 'high',
            file: filePath,
            line: i + 1,
            description: `Invalid ARIA attribute "${ariaAttr}". `
              + 'ARIA attributes must be valid per the WAI-ARIA specification.',
          });
        }
      }
    }

    return violations;
  }

  /**
   * Check for <html> element without lang attribute.
   * WCAG 3.1.1: Language of Page.
   */
  checkMissingLang(
    content: string,
    filePath: string,
  ): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];

    // Find <html> tag
    const htmlTagRegex = /<html\b([^>]*)>/i;
    const htmlMatch = htmlTagRegex.exec(content);

    if (htmlMatch) {
      const attrs = htmlMatch[1];
      if (!/\blang\s*=/i.test(attrs)) {
        // Determine the line number
        const beforeMatch = content.substring(0, htmlMatch.index);
        const line = beforeMatch.split('\n').length;

        violations.push({
          rule: 'html-has-lang',
          wcag: 'WCAG 3.1.1',
          severity: 'high',
          file: filePath,
          line,
          description: 'The <html> element must have a lang attribute '
            + 'to identify the primary language of the page.',
        });
      }
    }

    return violations;
  }

  /**
   * Check for empty <a> or <button> elements (no text content).
   * WCAG 2.4.4: Link Purpose / WCAG 4.1.2: Name, Role, Value.
   */
  checkEmptyInteractiveElements(
    content: string,
    filePath: string,
  ): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Check for empty <a> tags: <a ...></a> or <a ...> </a>
      const emptyLinkRegex = /<a\b([^>]*)>\s*<\/a>/gi;
      let match: RegExpExecArray | null;

      while ((match = emptyLinkRegex.exec(line)) !== null) {
        const attrs = match[1];
        // Skip if it has aria-label or aria-labelledby
        if (/\baria-label\s*=/i.test(attrs) || /\baria-labelledby\s*=/i.test(attrs)) {
          continue;
        }
        violations.push({
          rule: 'link-name',
          wcag: 'WCAG 2.4.4',
          severity: 'high',
          file: filePath,
          line: i + 1,
          description: 'Empty link element. Links must have discernible text '
            + 'for screen readers, either as text content, aria-label, or aria-labelledby.',
        });
      }

      // Check for empty <button> tags: <button ...></button> or <button ...> </button>
      const emptyButtonRegex = /<button\b([^>]*)>\s*<\/button>/gi;

      while ((match = emptyButtonRegex.exec(line)) !== null) {
        const attrs = match[1];
        if (/\baria-label\s*=/i.test(attrs) || /\baria-labelledby\s*=/i.test(attrs)) {
          continue;
        }
        violations.push({
          rule: 'button-name',
          wcag: 'WCAG 4.1.2',
          severity: 'high',
          file: filePath,
          line: i + 1,
          description: 'Empty button element. Buttons must have discernible text '
            + 'for screen readers, either as text content, aria-label, or aria-labelledby.',
        });
      }
    }

    return violations;
  }

  /**
   * Check for heading hierarchy violations (e.g., h1 followed by h3, skipping h2).
   * WCAG 1.3.1: Info and Relationships.
   */
  checkHeadingHierarchy(
    content: string,
    filePath: string,
  ): AccessibilityViolation[] {
    const violations: AccessibilityViolation[] = [];
    const lines = content.split('\n');

    // Collect all headings in order
    const headings: Array<{ level: number; line: number }> = [];
    const headingRegex = /<h([1-6])\b/gi;

    for (let i = 0; i < lines.length; i++) {
      let match: RegExpExecArray | null;
      while ((match = headingRegex.exec(lines[i])) !== null) {
        headings.push({
          level: parseInt(match[1], 10),
          line: i + 1,
        });
      }
    }

    // Check for skipped levels
    for (let i = 1; i < headings.length; i++) {
      const prev = headings[i - 1];
      const curr = headings[i];

      // A heading can go to any lower level (e.g., h2 -> h1) or to the next level up (h1 -> h2).
      // A violation occurs when skipping levels going deeper (e.g., h1 -> h3 skips h2).
      if (curr.level > prev.level + 1) {
        violations.push({
          rule: 'heading-order',
          wcag: 'WCAG 1.3.1',
          severity: 'medium',
          file: filePath,
          line: curr.line,
          description: `Heading level skipped: <h${curr.level}> follows <h${prev.level}>. `
            + `Expected <h${prev.level + 1}> or lower. Heading levels should not be skipped.`,
        });
      }
    }

    return violations;
  }

  // ─── Mapping ──────────────────────────────────────────────────────────

  /**
   * Map accessibility violations to AQB Finding[].
   */
  mapViolationsToFindings(
    violations: AccessibilityViolation[],
  ): Finding[] {
    return violations.map((v, index) => ({
      id: `axe-finding-${index + 1}`,
      domain: 'accessibility' as Domain,
      category: v.wcag,
      severity: v.severity,
      confidence: 0.85,
      location: {
        file: v.file,
        line_start: v.line,
        line_end: v.line,
      },
      description: v.description,
      metadata: {
        rule: v.rule,
        wcag: v.wcag,
      },
    }));
  }

  // ─── Helpers ──────────────────────────────────────────────────────────

  /**
   * Determine if a file path refers to an HTML file based on extension.
   */
  private isHtmlFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    for (const ext of HTML_EXTENSIONS) {
      if (lower.endsWith(ext)) return true;
    }
    return false;
  }
}
