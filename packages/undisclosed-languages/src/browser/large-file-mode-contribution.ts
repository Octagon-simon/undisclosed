/**
 * Opens oversized documents with a reduced editor configuration.
 *
 * Monaco keeps the minimap, sticky scroll, folding, bracket colourisation and
 * occurrence highlighting on for every model, and each of them walks the whole
 * document. On top of that the JSON language server answers with one symbol per
 * property: the 502 KB audio manifest (18,006 lines) comes back as 14,403
 * symbols and a 3.5 MB payload, which then feeds the outline and the sticky
 * scroll model. That is hundreds of milliseconds of main-thread work per open
 * in a clean session, and it multiplies on a machine that is already busy.
 *
 * Monaco's own large-file guard only starts at 20 MB / 300k lines, which this
 * never reaches, and Theia's `editor.largeFileOptimizations` preference is read
 * by nothing. This contribution is where that preference finally has an effect.
 */
import { inject, injectable } from '@theia/core/shared/inversify';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';

/** A document above either limit opens in large-file mode. */
export const LARGE_FILE_LINE_LIMIT = 5_000;
export const LARGE_FILE_BYTE_LIMIT = 512 * 1024;

export const LARGE_FILE_EDITOR_OPTIONS = {
    minimap: { enabled: false },
    stickyScroll: { enabled: false },
    folding: false,
    showFoldingControls: 'never' as const,
    occurrencesHighlight: 'off' as const,
    bracketPairColorization: { enabled: false },
    guides: { indentation: false, bracketPairs: false, highlightActiveIndentation: false },
    wordWrap: 'off' as const,
    renderWhitespace: 'none' as const,
    renderControlCharacters: false,
    codeLens: false,
};

type CodeEditor = ReturnType<MonacoEditor['getControl']>;

export function isLargeDocument(lineCount: number, byteLength: number): boolean {
    return lineCount > LARGE_FILE_LINE_LIMIT || byteLength > LARGE_FILE_BYTE_LIMIT;
}

@injectable()
export class LargeFileModeContribution implements FrontendApplicationContribution {

    @inject(EditorManager)
    protected readonly editorManager!: EditorManager;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    protected readonly instrumented = new WeakSet<CodeEditor>();

    onStart(): void {
        this.editorManager.onCurrentEditorChanged(widget => this.instrument(widget));
    }

    protected instrument(widget: EditorWidget | undefined): void {
        const editor = widget?.editor;
        if (!(editor instanceof MonacoEditor)) {
            return;
        }
        const control = editor.getControl();
        this.applyTo(control);
        if (!this.instrumented.has(control)) {
            this.instrumented.add(control);
            //the model is attached after the widget exists, so re-check on every swap
            control.onDidChangeModel(() => this.applyTo(control));
        }
    }

    protected applyTo(control: CodeEditor): void {
        if (this.preferences.get<boolean>('editor.largeFileOptimizations') === false) {
            return;
        }
        const model = control.getModel();
        if (model && isLargeDocument(model.getLineCount(), model.getValueLength())) {
            control.updateOptions(LARGE_FILE_EDITOR_OPTIONS);
        }
    }
}
