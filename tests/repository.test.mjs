import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ChatRepository, normalizeCatalog, openChat, deleteChat, renameChat,
    resolveCoreModuleUrls, CORE_MODULES, RECENT_CHATS_ENDPOINT,
    buildCharacterStemLookup, formatTauriFileSize,
} from '../src/repository.js';
import { chatKey } from '../src/model.js';
import { setPinnedChat } from '../src/storage.js';

const context = () => ({
    characters: [{ avatar: '甲.png', name: '甲', chat: '旧档' }],
    groups: [{ id: 'g1', name: '群聊', chats: ['旧档'] }],
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'mock' }),
    getThumbnailUrl: (_, name) => `/thumbnail?file=${encodeURIComponent(name)}`,
});
const rows = [
    { avatar: '甲.png', file_name: '旧档.jsonl', last_mes: 1000, chat_items: 200, file_size: '3 MB', mes: '<script>private</script>' },
    { group: 'g1', file_name: '旧档.jsonl', last_mes: '2025-01-02T00:00:00Z', chat_items: 2 },
    { avatar: '不存在.png', file_name: '孤立.jsonl' }, { file_name: '无角色.jsonl' },
];

function deletionContext() {
    const ctx = context(); const handlers = new Map();
    ctx.getCurrentChatId = () => undefined;
    ctx.eventTypes = { CHAT_DELETED: 'character', GROUP_CHAT_DELETED: 'group', CHAT_RENAMED: 'renamed' };
    ctx.eventSource = {
        on: (event, fn) => handlers.set(event, fn),
        removeListener: (event, fn) => { assert.equal(handlers.get(event), fn); handlers.delete(event); },
        emit: (event, payload) => handlers.get(event)?.(payload),
    };
    return { ctx, handlers };
}

test('subpath deployment resolves relative endpoint and 5-level / 4-level core module URLs accurately', () => {
    assert.equal(RECENT_CHATS_ENDPOINT, 'api/chats/recent');
    const urls = resolveCoreModuleUrls('https://example.com/sillytavern/scripts/extensions/third-party/SillyTavern-HomeChatFolders/src/repository.js');
    assert.equal(urls.script, 'https://example.com/sillytavern/script.js');
    assert.equal(urls.groupChats, 'https://example.com/sillytavern/scripts/group-chats.js');
});

test('character deletion passes the exact owner index and filename to core and requires its success event', async () => {
    const { ctx, handlers } = deletionContext();
    const chat = { kind: 'character', owner: '甲.png', name: '旧档' };
    await deleteChat(chat, () => ctx, async url => {
        assert.equal(url, CORE_MODULES.script);
        return { deleteCharacterChatByName: async (id, name) => {
            assert.equal(id, '0'); assert.equal(name, '旧档'); ctx.eventSource.emit('character', name);
        } };
    });
    assert.equal(handlers.size, 0);
    await assert.rejects(deleteChat(chat, () => ctx, async () => ({ deleteCharacterChatByName: async () => {} })), /未确认删除/);
    assert.equal(handlers.size, 0);
});

test('successful group deletion uses the native group ID, preserves the core update, and ignores character namesakes', async () => {
    const { ctx, handlers } = deletionContext(); ctx.groups[0].id = 42;
    const chat = { kind: 'group', owner: '42', name: '旧档' };
    await deleteChat(chat, () => ctx, async url => {
        assert.equal(url, CORE_MODULES.groupChats);
        return { deleteGroupChatByName: async (id, name) => {
            assert.equal(id, 42); assert.equal(name, '旧档');
            ctx.groups[0].chats = []; ctx.eventSource.emit('group', name);
        } };
    });
    assert.deepEqual(ctx.groups[0].chats, []); assert.equal(handlers.size, 0);
});

test('failed native group deletion restores optimistic membership and active-chat pointer', async () => {
    for (const throws of [false, true]) {
        const { ctx, handlers } = deletionContext(); const group = ctx.groups[0];
        group.chats = ['前', '旧档', '后']; group.chat_id = '旧档';
        await assert.rejects(deleteChat({ kind: 'group', owner: 'g1', name: '旧档' }, () => ctx, async () => ({
            deleteGroupChatByName: async () => {
                group.chats.splice(1, 1); group.chat_id = '后';
                if (throws) throw new Error('网络断开');
            },
        })), /未确认删除|网络断开/);
        assert.deepEqual(group.chats, ['前', '旧档', '后']); assert.equal(group.chat_id, '旧档'); assert.equal(handlers.size, 0);
    }
});

test('deletion refuses missing owners, missing group membership, and a chat opened while imports load', async () => {
    const { ctx } = deletionContext();
    const never = async () => ({ deleteCharacterChatByName: () => assert.fail('must not delete'), deleteGroupChatByName: () => assert.fail('must not delete') });
    await assert.rejects(deleteChat({ kind: 'character', owner: '不存在.png', name: '旧档' }, () => ctx, never), /已改变/);
    await assert.rejects(deleteChat({ kind: 'group', owner: 'g1', name: '不存在' }, () => ctx, never), /已改变/);
    await assert.rejects(deleteChat({ kind: 'character', owner: '甲.png', name: '旧档' }, () => ctx, async () => {
        ctx.getCurrentChatId = () => '刚打开的聊天'; return never();
    }), /其他会话/);
});

test('an unrelated native deletion event is not accepted as confirmation', async () => {
    const { ctx, handlers } = deletionContext();
    await assert.rejects(deleteChat({ kind: 'character', owner: '甲.png', name: '旧档' }, () => ctx, async () => ({
        deleteCharacterChatByName: async () => ctx.eventSource.emit('character', '其他档'),
    })), /未确认删除/);
    assert.equal(handlers.size, 0);
});

test('a later event subscriber error cannot undo confirmed deletion', async () => {
    const { ctx } = deletionContext();
    await deleteChat({ kind: 'character', owner: '甲.png', name: '旧档' }, () => ctx, async () => ({
        deleteCharacterChatByName: async (_, name) => { ctx.eventSource.emit('character', name); throw new Error('other extension'); },
    }));
});

test('normalizes native recent payload, keeps .jsonl.jsonl distinct from .jsonl, and precomputes search/date fields', () => {
    const extra = [
        ...rows,
        { avatar: '甲.png', file_name: '存档.jsonl', last_mes: 2000 },
        { avatar: '甲.png', file_name: '存档.jsonl.jsonl', last_mes: 3000 },
    ];
    const data = normalizeCatalog(extra, context());
    assert.equal(data.chats.length, 4); assert.equal(data.skipped, 2);
    assert.equal(data.chats[0].name, '旧档');
    assert.equal(data.chats[0].preview, '<script>private</script>');
    assert.ok(data.chats[0].dateText.length > 0);
    assert.equal(data.chats[0].searchText, '甲\n旧档');
    const names = data.chats.map(c => c.name);
    assert.ok(names.includes('存档'));
    assert.ok(names.includes('存档.jsonl'));
});

test('inline renameChat confirms via CHAT_RENAMED, resolves sanitized filename, and syncs default character chat pointer', async () => {
    const { ctx, handlers } = deletionContext();
    let syncedPointer = null;
    const chat = { key: chatKey('character', '甲.png', '旧档'), kind: 'character', owner: '甲.png', name: '旧档' };
    const result = await renameChat(chat, 'Chapter 1: Rain', () => ctx, async url => {
        assert.equal(url, CORE_MODULES.script);
        return {
            renameGroupOrCharacterChat: async ({ characterId, oldFileName, newFileName }) => {
                assert.equal(characterId, '0');
                assert.equal(oldFileName, '旧档');
                assert.equal(newFileName, 'Chapter 1: Rain');
                // Simulate ST 1.19.0 emitting unsanitized renamed_file while server sanitized it
                ctx.eventSource.emit('renamed', {
                    avatarId: '甲.png',
                    oldFileName: '旧档.jsonl',
                    newFileName: 'Chapter 1: Rain.jsonl',
                });
            },
            updateRemoteChatName: async (id, name) => { syncedPointer = [id, name]; },
        };
    });
    assert.equal(handlers.size, 0);
    assert.equal(result.newName, 'Chapter 1 Rain');
    assert.equal(ctx.characters[0].chat, 'Chapter 1 Rain');
    assert.deepEqual(syncedPointer, [0, 'Chapter 1 Rain']);
});

test('full scan omits max, forwards pinnedChats payload, and includes CSRF headers', async () => {
    const ctx = context();
    setPinnedChat(ctx, { kind: 'character', owner: '甲.png', name: '旧档' }, true);
    const requests = [];
    const repo = new ChatRepository(() => ctx, { fetcher: async (url, init) => {
        requests.push({ url, init }); return { ok: true, json: async () => rows };
    } });
    await repo.load(); await repo.load({ full: true });
    const firstBody = JSON.parse(requests[0].init.body);
    assert.equal(firstBody.max, 60);
    assert.equal(firstBody.pinned.length, 1);
    assert.equal(firstBody.pinned[0].file_name, '旧档.jsonl');
    assert.equal(Object.hasOwn(JSON.parse(requests[1].init.body), 'max'), false);
    assert.equal(requests[1].url, 'api/chats/recent');
    assert.equal(requests[1].init.headers['X-CSRF-Token'], 'mock');
    assert.equal(repo.complete, true);
});

test('concurrent callers share one scan, including promotion of partial to full', async () => {
    let requests = 0;
    const repo = new ChatRepository(context, { fetcher: async () => {
        requests++; await new Promise(r => setTimeout(r, 8)); return { ok: true, json: async () => rows };
    } });
    await Promise.all([repo.load(), repo.load({ full: true }), repo.load({ full: true })]);
    assert.equal(requests, 2); assert.equal(repo.complete, true);
});

test('scan failure retains already available catalog and never claims full coverage', async () => {
    let fail = false;
    const repo = new ChatRepository(context, { fetcher: async () => fail ? { ok: false, status: 503 } : { ok: true, json: async () => rows } });
    await repo.load(); const snapshot = repo.chats; fail = true;
    await assert.rejects(repo.load({ full: true }), /503/);
    assert.equal(repo.chats, snapshot); assert.equal(repo.complete, false);
});

test('late responses after disposal cannot change catalog', async () => {
    let resolve;
    const repo = new ChatRepository(context, { fetcher: async () => new Promise(r => { resolve = r; }) });
    const pending = repo.load({ full: true }); repo.dispose();
    resolve({ ok: true, json: async () => rows });
    await assert.rejects(pending, /取消/);
    assert.equal(repo.chats.length, 0); assert.equal(repo.complete, false);
});

test('character opening selects correct owner before opening named file', async () => {
    const ctx = context(); let active; let current;
    ctx.getCurrentChatId = () => current;
    ctx.selectCharacterById = async id => { ctx.characterId = id; current = '其他档'; };
    ctx.openCharacterChat = async name => { assert.equal(active, '甲.png'); current = name; };
    ctx.saveSettingsDebounced = () => {};
    await openChat({ kind: 'character', owner: '甲.png', name: '旧档' }, () => ctx, async url => {
        assert.equal(url, CORE_MODULES.script); return { setActiveCharacter: owner => { active = owner; } };
    });
    assert.equal(current, '旧档');
});

test('a refused character switch never opens a file in the wrong character', async () => {
    const ctx = context(); ctx.getCurrentChatId = () => undefined;
    ctx.selectCharacterById = async () => {}; ctx.characterId = 10;
    ctx.openCharacterChat = () => { throw new Error('must not be reached'); };
    await assert.rejects(openChat({ kind: 'character', owner: '甲.png', name: '旧档' }, () => ctx, async () => ({})), /无法切换/);
});

test('a different conversation opened while modules load is never overwritten', async () => {
    const ctx = context(); let current;
    ctx.getCurrentChatId = () => current;
    ctx.selectCharacterById = () => { throw new Error('must not switch'); };
    await assert.rejects(openChat({ kind: 'character', owner: '甲.png', name: '旧档' }, () => ctx, async () => {
        current = '用户刚打开的另一个聊天'; return {};
    }), /页面已切换/);
    assert.equal(current, '用户刚打开的另一个聊天');
});

test('group opening validates membership and selects the actual group ID', async () => {
    const ctx = context(); let current;
    ctx.getCurrentChatId = () => current; ctx.saveSettingsDebounced = () => {};
    ctx.openGroupChat = async (id, name) => { assert.equal(id, 'g1'); assert.equal(ctx.groupId, 'g1'); current = name; };
    await openChat({ kind: 'group', owner: 'g1', name: '旧档' }, () => ctx, async url => url === CORE_MODULES.script ? {} : {
        openGroupById: async id => { ctx.groupId = id; current = '别的会话'; return true; },
    });
    assert.equal(current, '旧档');
    current = undefined;
    await assert.rejects(openChat({ kind: 'group', owner: 'g1', name: '不存在' }, () => ctx, async () => ({})), /群聊已改变/);
    assert.equal(chatKey('group', 'g1', current ?? 'x'), '["group","g1","x"]');
});

test('TauriTavern native safeInvoke resolves unsuffixed and numbered multi-cards by exact filename stem without displayName hijacking', async () => {
    const ctx = {
        characters: [
            { avatar: '乃琳.png', name: '乃琳' },
            { avatar: '乃琳1.png', name: '乃琳' },
            { avatar: '乃琳9.png', name: '乃琳' },
            { avatar: '已删角色1.png', name: '已删角色' },
            { avatar: '已删角色9.png', name: '已删角色' },
        ],
        groups: [{ id: 'g1', name: '枝江夜话', chats: ['团播回放'] }],
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        getThumbnailUrl: (_, name) => `/thumbnail?file=${encodeURIComponent(name)}`,
    };
    setPinnedChat(ctx, { kind: 'character', owner: '乃琳.png', name: '乃琳 - 金丝雀 - 基座' }, true);

    const calls = [];
    const previousTauri = globalThis.__TAURITAVERN__;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('HTTP /api/chats/recent must be bypassed in TauriTavern'); };
    globalThis.__TAURITAVERN__ = {
        ready: Promise.resolve(),
        invoke: {
            safeInvoke: async (cmd, args) => {
                calls.push([cmd, args]);
                if (cmd === 'get_all_groups') return ctx.groups;
                if (cmd === 'list_recent_chat_summaries') {
                    return [
                        { character_name: '乃琳', file_name: '乃琳 - 金丝雀 - 基座', file_size: 1572888, message_count: 180, preview: '旧档长对话', date: 1000 },
                        { character_name: '乃琳9', file_name: '舞台后记', file_size: 20480, message_count: 12, preview: '新卡对话', date: 5000 },
                        // Deleted unsuffixed `已删角色.png` must be treated as orphan, never hijacked to `已删角色9.png`
                        { character_name: '已删角色', file_name: '遗留孤档', file_size: 512, message_count: 2, preview: 'orphan', date: 9000 },
                    ];
                }
                if (cmd === 'list_recent_group_chat_summaries') {
                    return [
                        { file_name: '团播回放', file_size: 4096, message_count: 30, preview: '群聊摘要', date: 3000 },
                    ];
                }
                throw new Error(`unexpected command ${cmd}`);
            },
        },
    };
    try {
        const repo = new ChatRepository(() => ctx, { initialMax: 60 });
        const loaded = await repo.load();
        assert.equal(loaded.length, 3);
        assert.equal(repo.skipped, 1, 'orphan unsuffixed directory is skipped rather than misattributed to *9.png');

        // Pinned chat from unsuffixed `乃琳.png` floats first and keeps exact owner `乃琳.png`
        assert.equal(loaded[0].owner, '乃琳.png');
        assert.equal(loaded[0].name, '乃琳 - 金丝雀 - 基座');
        assert.equal(loaded[0].fileSize, '1.5 MB');

        // Numbered card and group chat remain intact
        assert.equal(loaded[1].owner, '乃琳9.png');
        assert.equal(loaded[1].name, '舞台后记');
        assert.equal(loaded[2].kind, 'group');
        assert.equal(loaded[2].owner, 'g1');

        const charCall = calls.find(([c]) => c === 'list_recent_chat_summaries');
        assert.deepEqual(charCall[1].pinned, [{ character_name: '乃琳', file_name: '乃琳 - 金丝雀 - 基座' }]);
        assert.equal(charCall[1].max_entries, 61);
    } finally {
        globalThis.__TAURITAVERN__ = previousTauri;
        globalThis.fetch = previousFetch;
    }
});

test('TauriTavern adapter supports abort on dispose, formats sizes accurately, and falls back to HTTP on unknown command', async () => {
    assert.equal(formatTauriFileSize(0), '0 B');
    assert.equal(formatTauriFileSize(1536), '1.5 KB');
    assert.equal(formatTauriFileSize(15 * 1024), '15 KB');
    const lookup = buildCharacterStemLookup([
        { avatar: 'default_Seraphina.png', name: 'Seraphina' },
        { avatar: 'Alice.PNG', name: 'Alice' },
    ]);
    assert.equal(lookup.resolve('Seraphina'), 'default_Seraphina.png');
    assert.equal(lookup.resolve('Alice'), 'Alice.PNG');

    // Fallback to HTTP if a future host removes list_recent_chat_summaries
    let httpUsed = false;
    const fallbackRepo = new ChatRepository(context, {
        tauriInvoker: async cmd => {
            if (cmd === 'get_all_groups') return [];
            throw new Error('Command list_recent_chat_summaries not found');
        },
        fetcher: async () => { httpUsed = true; return { ok: true, json: async () => rows }; },
    });
    await fallbackRepo.load({ full: true });
    assert.equal(httpUsed, true);
    assert.equal(fallbackRepo.complete, true);

    // Abort mid-flight during Tauri invoke
    let release;
    const abortRepo = new ChatRepository(context, {
        tauriInvoker: () => new Promise(r => { release = r; }),
    });
    const pending = abortRepo.load({ full: true });
    abortRepo.dispose();
    release?.([]);
    await assert.rejects(pending, /取消/);
    assert.equal(abortRepo.chats.length, 0);
});
