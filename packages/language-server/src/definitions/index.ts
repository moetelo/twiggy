import type {
    Connection,
    Definition,
    DefinitionParams,
    WorkspaceFolder,
} from 'vscode-languageserver';
import { Range } from 'vscode-languageserver';
import {
    getNodeRange,
    getStringNodeValue,
    isBlockIdentifier,
    isPathInsideTemplateEmbedding,
} from '../utils/node';
import type { Document, DocumentCache } from '../documents';
import { pointToPosition } from '../utils/position';
import { positionsEqual } from '../utils/position/comparePositions';
import { documentUriToFsPath } from '../utils/uri';
import type { PhpExecutor } from '../phpInterop/PhpExecutor';
import { findParentByType } from '../utils/node/findParentByType';
import type { SyntaxNode } from 'web-tree-sitter';

export class DefinitionProvider {
    workspaceFolderPath: string;
    phpExecutor: PhpExecutor | null = null;

    constructor(
        private readonly connection: Connection,
        private readonly documentCache: DocumentCache,
        workspaceFolder: WorkspaceFolder,
    ) {
        this.workspaceFolderPath = documentUriToFsPath(workspaceFolder.uri);
        this.connection.onDefinition(this.onDefinition.bind(this));
    }

    async onDefinition(params: DefinitionParams): Promise<Definition | undefined> {
        const document = await this.documentCache.get(params.textDocument.uri);
        const cursorNode = document.deepestAt(params.position);

        if (isPathInsideTemplateEmbedding(cursorNode)) {
            const templateDocument = await this.documentCache.resolveByTwigPath(
                getStringNodeValue(cursorNode),
            );

            if (!templateDocument) return undefined;

            return {
                uri: templateDocument.uri,
                range: Range.create(0, 0, 0, 0),
            };
        }

        if (isBlockIdentifier(cursorNode)) {
            return this.#resolveBlockIdentifier(document, cursorNode);
        }

        if (cursorNode.type === 'variable') {
            return this.#resolveVariable(document, cursorNode);
        }

        if (cursorNode.type === 'property') {
            const macroName = cursorNode.text;
            const importName = cursorNode.parent?.firstChild?.text;
            if (importName === undefined) return undefined;

            const importedDocument = await this.documentCache.resolveImport(
                document,
                importName,
                params.position,
            );
            return macroDefinition(importedDocument, macroName);
        }

        const typeIdentifierNode = findParentByType(cursorNode, 'qualified_name');
        if (typeIdentifierNode) {
            if (!this.phpExecutor) return undefined;

            const result = await this.phpExecutor.getClassDefinition(typeIdentifierNode.text);
            if (!result?.path) return undefined;

            return {
                uri: result.path,
                range: getNodeRange(typeIdentifierNode),
            };
        }

        return undefined;
    }

    async #resolveVariable(document: Document, node: SyntaxNode) {
        const alias = node.parent?.type === 'as_operator' ? node.parent : null;
        const statement = (alias ?? node).parent;
        const source = statement?.type === 'from' ? statement.childForFieldName('expr') : null;

        // In "from template import name as alias", template is still a local lookup.
        if (source && !source.equals(node)) {
            const name = alias ? alias.childForFieldName('left') : node;
            if (!name) return undefined;
            if (source.text === '_self') return macroDefinition(document, name.text);
            if (source.type !== 'string') return undefined;

            const target = await this.documentCache.resolveByTwigPath(getStringNodeValue(source));
            return macroDefinition(target, name.text);
        }

        const variables = document.getLocalsAt(pointToPosition(node.startPosition));
        const symbol = variables.find(x => x.name === node.text);
        if (!symbol) return undefined;

        return { uri: document.uri, range: symbol.nameRange };
    }

    async #resolveBlockIdentifier(
        document: Document,
        cursorNode: SyntaxNode,
    ): Promise<Definition | undefined> {
        if (!cursorNode.parent) {
            return undefined;
        }

        if (cursorNode.parent.type === 'block') {
            const blockName =
                cursorNode.type === 'string' ? getStringNodeValue(cursorNode) : cursorNode.text;

            return this.#resolveBlockSymbol(blockName, document, cursorNode);
        }

        if (cursorNode.parent.type === 'arguments') {
            const { namedChildren } = cursorNode.parent;
            const [blockNameArgNode] = namedChildren;
            const templatePathArgNode = namedChildren.at(1);

            const blockName =
                blockNameArgNode.type === 'string'
                    ? getStringNodeValue(blockNameArgNode)
                    : blockNameArgNode.text;

            if (!templatePathArgNode) {
                return this.#resolveBlockSymbol(blockName, document, cursorNode);
            }

            const path = getStringNodeValue(templatePathArgNode);
            const resolvedDocument = await this.documentCache.resolveByTwigPath(path);

            if (!resolvedDocument) {
                // target template not found
                return undefined;
            }

            if (!cursorNode.equals(templatePathArgNode)) {
                return this.#resolveBlockSymbol(blockName, resolvedDocument, cursorNode);
            }

            return {
                uri: resolvedDocument.uri,
                range: Range.create(0, 0, 0, 0),
            };
        }

        return undefined;
    }

    async #resolveBlockSymbol(
        blockName: string,
        initialDocument: Document,
        cursorNode: SyntaxNode,
    ) {
        let extendedDocument: Document | undefined = initialDocument;
        while (extendedDocument) {
            const blockSymbol = extendedDocument.getBlock(blockName);
            if (
                !blockSymbol ||
                positionsEqual(blockSymbol.nameRange.start, getNodeRange(cursorNode).start)
            ) {
                extendedDocument = await this.getExtendedTemplate(extendedDocument);
                continue;
            }
            return {
                uri: extendedDocument.uri,
                range: blockSymbol.nameRange,
            };
        }
        return undefined;
    }

    private async getExtendedTemplate(document: Document) {
        if (!document.locals.extends) {
            return undefined;
        }

        return this.documentCache.resolveByTwigPath(document.locals.extends);
    }
}

function macroDefinition(document: Document | undefined, name: string) {
    if (!document) return undefined;
    const macro = document.locals.macro.find(x => x.name === name);
    if (!macro) return undefined;

    return { uri: document.uri, range: macro.nameRange };
}
