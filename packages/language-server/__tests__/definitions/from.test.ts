import { beforeAll, describe, test } from 'bun:test';
import * as assert from 'node:assert/strict';
import { DefinitionProvider } from 'definitions';
import { DocumentCache } from 'documents/DocumentCache';
import { toDocumentUri } from 'utils/uri';
import { parseCursor, parseRange } from '../__helpers__/fixtures';
import { createNullConnection, MockEnvironment } from '../__helpers__/mocks';
import { initializeTestParser } from '../__helpers__/parser';

describe('from import definitions', () => {
    beforeAll(initializeTestParser);

    const workspace = { name: 'test', uri: toDocumentUri(__dirname) };
    const baseUri = `${workspace.uri}/base.html.twig`;
    const uri = `${workspace.uri}/helpers.html.twig`;
    const { text, range } = parseRange(
        '{% macro other() %}{% endmacro %}\n{% macro $0style_asset$0() %}{% endmacro %}',
    );

    async function definition(code: string) {
        const cache = new DocumentCache(workspace);
        cache.configure(MockEnvironment, null);
        const provider = new DefinitionProvider(createNullConnection(), cache, workspace);
        await cache.get(uri, text);
        const cursor = parseCursor(code);
        const document = await cache.get(baseUri, cursor.text);
        return provider.onDefinition({
            textDocument: { uri: document.uri },
            position: cursor.position,
        });
    }

    test('resolves the selected macro instead of a same-named local', async () => {
        const result = await definition(
            `{% set style_asset = 1 %}{% from "helpers.html.twig" import other, style_$0asset %}`,
        );
        assert.deepEqual(result, { uri, range });
    });

    test('both sides of an alias resolve the original macro', async () => {
        for (const name of ['style_$0asset as css', 'style_asset as c$0ss']) {
            const result = await definition(`{% from 'helpers.html.twig' import ${name} %}`);
            assert.deepEqual(result, { uri, range });
        }
    });

    test('a variable used as the source still resolves locally', async () => {
        const local = parseRange(`{% set $0template$0 = "helpers.html.twig" %}`);
        const result = await definition(`${local.text}{% from tem$0plate import style_asset %}`);
        assert.deepEqual(result, { uri: baseUri, range: local.range });
    });

    test('does not guess a missing macro from the alias', async () => {
        const result = await definition(
            `{% from 'helpers.html.twig' import absent as style_$0asset %}`,
        );
        assert.equal(result, undefined);
    });
});
