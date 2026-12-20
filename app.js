// ==================== IndexedDB 存储层（替代 localStorage，容量近乎无限） ====================
var _IDB = (function() {
    var DB_NAME = 'BillAppDB';
    var DB_VERSION = 1;
    var STORE_NAME = 'kvStore';
    var _db = null;

    function open() {
        return new Promise(function(resolve, reject) {
            if (_db) return resolve(_db);
            var req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function(e) {
                var db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };
            req.onsuccess = function(e) { _db = e.target.result; resolve(_db); };
            req.onerror = function(e) { reject(e.target.error); };
        });
    }

    return {
        getItem: function(key) {
            return open().then(function(db) {
                return new Promise(function(resolve, reject) {
                    var tx = db.transaction(STORE_NAME, 'readonly');
                    var store = tx.objectStore(STORE_NAME);
                    var req = store.get(key);
                    req.onsuccess = function() { resolve(req.result || null); };
                    req.onerror = function() { reject(req.error); };
                });
            });
        },
        setItem: function(key, value) {
            return open().then(function(db) {
                return new Promise(function(resolve, reject) {
                    var tx = db.transaction(STORE_NAME, 'readwrite');
                    var store = tx.objectStore(STORE_NAME);
                    var req = store.put(value, key);
                    req.onsuccess = function() { resolve(); };
                    req.onerror = function() { reject(req.error); };
                });
            });
        },
        removeItem: function(key) {
            return open().then(function(db) {
                return new Promise(function(resolve, reject) {
                    var tx = db.transaction(STORE_NAME, 'readwrite');
                    var store = tx.objectStore(STORE_NAME);
                    var req = store.delete(key);
                    req.onsuccess = function() { resolve(); };
                    req.onerror = function() { reject(req.error); };
                });
            });
        }
    };
})();

// 内存缓存（减少 IDB 读取）
var _CACHE = { cred: null, lastAcct: null };
var _COL_WIDTH_CACHE = {};

// 首次加载：从 localStorage 迁移到 IndexedDB
function _migrateFromLocalStorage() {
    return _IDB.getItem('billApp_data').then(function(existing) {
        if (existing) return; // 已有数据，无需迁移
        try {
            var raw = localStorage.getItem('billApp_data');
            if (raw) {
                var data = JSON.parse(raw);
                var promises = [];
                promises.push(_IDB.setItem('billApp_data', data));
                // 迁移凭据
                var cred = localStorage.getItem('billApp_savedCred');
                if (cred) promises.push(_IDB.setItem('billApp_savedCred', cred));
                var lastAcct = localStorage.getItem('billApp_lastAccount');
                if (lastAcct) promises.push(_IDB.setItem('billApp_lastAccount', lastAcct));
                // 迁移列宽
                var keys = Object.keys(localStorage).filter(function(k) { return k.indexOf('billColWidths_') === 0; });
                keys.forEach(function(k) { promises.push(_IDB.setItem(k, localStorage.getItem(k))); });
                return Promise.all(promises).then(function() {
                    // 清理 localStorage
                    localStorage.removeItem('billApp_data');
                    localStorage.removeItem('billApp_savedCred');
                    localStorage.removeItem('billApp_lastAccount');
                    keys.forEach(function(k) { localStorage.removeItem(k); });
                    console.log('数据已从 localStorage 迁移到 IndexedDB');
                });
            }
        } catch(e) {
            console.error('数据迁移失败', e);
        }
    });
}

// ==================== GitHub 云同步层（repo 文件存储，用户手动配置 Token） ====================
// Token 不写死代码中（避免 GitHub 自动撤销），由用户手动在设置页填写并保存到 IndexedDB。
// 首次使用需在设置页「云同步」处粘贴 Token 并保存；换设备/换浏览器需重新填写一次。
var _SYNC_TOKEN = null;   // 从 IndexedDB 读取
var _BUILTIN_SYNC_TOKEN = null;   // 已移除内置 Token，避免 GitHub 自动撤销
var _SYNC_SHA = null;       // 云端文件 SHA，用于更新
var _SYNC_READY = false;    // 有 Token 才启用
var _SYNC_TIMER = null;
var _PUSH_TIMER = null;
var _IS_SYNCING = false;
var _LAST_SYNC_HASH = '';
var _SYNC_REPO = 'blunth206/bill-app';
var _SYNC_PATH = '/repos/' + _SYNC_REPO + '/contents/sync-data.json';
// 最近删除的账单ID及删除时间，防止同步时从云端拉回已删数据
var _deletedBills = {}; // { billId: ISO_timestamp }

function initCloudSync() {
    return _IDB.getItem('billApp_syncToken').then(function(saved) {
        if (saved) {
            _SYNC_TOKEN = saved;
        } else if (_BUILTIN_SYNC_TOKEN) {
            // 用户未配置时，自动使用内置 token
            _SYNC_TOKEN = _BUILTIN_SYNC_TOKEN;
            _IDB.setItem('billApp_syncToken', _BUILTIN_SYNC_TOKEN);
        }
        if (_SYNC_TOKEN) {
            _SYNC_READY = true;
            updateSyncStatus('已连接');
            startPolling();
        } else {
            _SYNC_READY = false;
            updateSyncStatus('未配置');
        }
        var input = document.getElementById('syncTokenInput');
        if (input && _SYNC_TOKEN) input.value = _SYNC_TOKEN;
    }).catch(function() {
        if (_BUILTIN_SYNC_TOKEN) {
            _SYNC_TOKEN = _BUILTIN_SYNC_TOKEN;
            _SYNC_READY = true;
            updateSyncStatus('已连接');
            startPolling();
        } else {
            _SYNC_READY = false;
            updateSyncStatus('未配置');
        }
    });
}

function _apiFetch(method, path, body) {
    return _apiFetchRetry(method, path, body, 0);
}

// 带自动重试的 API 请求，应对 GitHub HTTP/2 间歇性解码错误
function _apiFetchRetry(method, path, body, attempt) {
    attempt = attempt || 0;
    var headers = {
        'Authorization': 'token ' + _SYNC_TOKEN,
        'Accept': 'application/vnd.github.v3+json'
    };
    var opts = { method: method, headers: headers, cache: 'no-store' };
    if (body) {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    // 尝试强制 HTTP/1.1，避免 GitHub HTTP/2 响应在部分网络下的解码错误
    opts.headers['X-Requested-With'] = 'bill-app';
    var url = 'https://api.github.com' + path;
    console.log('[同步] API请求:', method, url, body ? '(有body)' : '');
    return fetch(url, opts).then(function(r) {
        if (!r.ok) {
            if (r.status === 401 || r.status === 403) {
                updateSyncStatus('Token无效');
                _SYNC_READY = false;
            }
            if (r.status === 404) return null;
            return r.text().then(function(text) {
                var detail = '';
                try { var err = JSON.parse(text); if (err && err.message) detail = err.message; } catch(e) {}
                console.error('[同步] API错误响应', r.status, text.substring(0, 400));
                throw new Error('API ' + r.status + (detail ? ': ' + detail : ''));
            });
        }
        return r.json();
    }).catch(function(err) {
        // 网络错误（如 HTTP/2 解码失败）时自动重试最多2次
        var msg = (err && err.message) || '';
        var isNetworkErr = /fetch|network|failed|http2|typeerror|could not/i.test(msg);
        if (isNetworkErr && attempt < 2) {
            console.warn('[同步] 网络错误，' + (attempt + 1) + '秒后重试 (' + (attempt + 1) + '/2):', msg);
            return new Promise(function(resolve) {
                setTimeout(resolve, 1000 * (attempt + 1));
            }).then(function() {
                return _apiFetchRetry(method, path, body, attempt + 1);
            });
        }
        throw err;
    });
}

// 正在推送中的标志（防止并发推送）
var _PUSH_RETRY_COUNT = 0;
var _PUSH_MAX_RETRY = 2;

function syncPush(retryCount) {
    if (!_SYNC_READY || _IS_SYNCING) return Promise.resolve();
    _IS_SYNCING = true;
    var attempt = (typeof retryCount === 'number') ? retryCount : 0;
    
    // 安全检查：防止误删大量数据后自动同步
    var localBillCount = APP_DATA.bills.length;
    if (typeof _lastKnownBillCount === 'number' && _lastKnownBillCount > 10 && localBillCount === 0) {
        _IS_SYNCING = false;
        updateSyncStatus('已取消（数据为空）');
        showToast('已阻止自动同步（数据为空）', 'error');
        return Promise.reject('安全拦截：数据为空');
    }
    if (typeof _lastKnownBillCount === 'number' && _lastKnownBillCount > 10 && localBillCount < _lastKnownBillCount * 0.3) {
        _IS_SYNCING = false;
        updateSyncStatus('已取消（数据异常减少）');
        showToast('数据大幅减少，已阻止同步', 'error');
        return Promise.reject('安全拦截：数据异常减少');
    }
    
    var syncData = {
        accounts: APP_DATA.accounts.map(function(a) {
            return { id: a.id, name: a.name, role: a.role, password: a.password, createdAt: a.createdAt, updatedAt: a.updatedAt };
        }),
        billUsers: APP_DATA.billUsers,
        bills: APP_DATA.bills,
        deletedBills: JSON.parse(JSON.stringify(_deletedBills)), // 跨设备删除传播
        boxTemplates: typeof _boxTemplates !== 'undefined' ? _boxTemplates : [], // 框选模板同步到云端
        updatedAt: new Date().toISOString()
    };
    var content = JSON.stringify(syncData);
    var hash = _hashCode(content);
    if (hash === _LAST_SYNC_HASH) { _IS_SYNCING = false; return Promise.resolve(); }

    var body = {
        message: 'sync: ' + new Date().toLocaleString(),
        content: btoa(unescape(encodeURIComponent(content)))
    };
    if (_SYNC_SHA) body.sha = _SYNC_SHA;

    console.log('[同步] 推送中... 账单' + localBillCount + '条, 尝试' + (attempt + 1) + '/' + (_PUSH_MAX_RETRY + 1));
    return _apiFetch('PUT', _SYNC_PATH, body).then(function(r) {
        if (r && r.content && r.content.sha) {
            _SYNC_SHA = r.content.sha;
        }
        _LAST_SYNC_HASH = hash;
        _lastKnownBillCount = localBillCount;
        updateSyncStatus('已同步');
        console.log('[同步] 推送成功! ' + localBillCount + '条账单');
        if (attempt > 0) showToast('云端同步成功', 'success');
        // 顺带生成一份云端快照（受间隔限制；失败不影响主同步）
        try { backupToGitHub(false); } catch (e) {}
        return r;
    }).catch(function(e) {
        // 只有 409 云端冲突才重试，且先拉取合并后再推送
        if (attempt < _PUSH_MAX_RETRY && e.message && e.message.indexOf('API 409') === 0) {
            console.log('[同步] 检测到云端冲突，' + (attempt + 1) + '/' + _PUSH_MAX_RETRY + ' 秒后拉取合并再推送');
            return new Promise(function(resolve) { setTimeout(resolve, 1000 + attempt * 1000); }).then(function() {
                _IS_SYNCING = false; // 临时放开，让 syncPull 拉取最新数据
                return syncPull().then(function() {
                    return syncPush(attempt + 1);
                });
            });
        }
        console.error('[同步] 推送失败:', e.message || e);
        updateSyncStatus('同步失败');
        if (attempt === 0) showToast('云端同步失败，稍后自动重试', 'error');
        throw e;
    }).finally(function() {
        _IS_SYNCING = false;
    });
}

// ==================== GitHub 自动快照备份 ====================
// 说明：sync-data.json 始终是最新实时数据；这里另外按「日期时间」生成快照，
// 只保留最近 N 份，循环覆盖，用于数据被误清空后回滚。
var _BACKUP_DIR = '/repos/' + _SYNC_REPO + '/contents/backups';
var _BACKUP_KEEP = 20;                       // 保留份数
var _BACKUP_INTERVAL_MS = 60 * 60 * 1000;    // 最快每 60 分钟一份（调小则历史更短、仓库提交更多）
var _LAST_BACKUP_AT = 0;
var _BACKUP_RUNNING = false;
try { _LAST_BACKUP_AT = parseInt(localStorage.getItem('billApp_lastBackupAt') || '0', 10) || 0; } catch (e) {}

function _pad2(n) { return (n < 10 ? '0' : '') + n; }

function updateBackupStatus(text) {
    var el = document.getElementById('backupStatus');
    if (el && typeof text === 'string') el.textContent = text;
}

// force=true 时忽略间隔限制（设置页「立即备份」按钮）
function backupToGitHub(force) {
    if (!_SYNC_READY || _BACKUP_RUNNING) return Promise.resolve(false);
    if (!force && _LAST_BACKUP_AT && (Date.now() - _LAST_BACKUP_AT) < _BACKUP_INTERVAL_MS) {
        return Promise.resolve(false);
    }
    if (!APP_DATA.bills || APP_DATA.bills.length === 0) return Promise.resolve(false); // 空数据绝不备份

    _BACKUP_RUNNING = true;
    var d = new Date();
    var name = 'backup-' + d.getFullYear() + _pad2(d.getMonth() + 1) + _pad2(d.getDate()) +
        '-' + _pad2(d.getHours()) + _pad2(d.getMinutes()) + _pad2(d.getSeconds()) + '.json';
    var backup = {
        version: 1,
        exportedAt: d.toISOString(),
        accounts: APP_DATA.accounts,
        billUsers: APP_DATA.billUsers,
        bills: APP_DATA.bills
    };
    var content = JSON.stringify(backup);
    var body = {
        message: 'backup: ' + d.toLocaleString() + ' (' + APP_DATA.bills.length + ' 条)',
        content: btoa(unescape(encodeURIComponent(content)))
    };

    return _apiFetch('PUT', _BACKUP_DIR + '/' + name, body).then(function() {
        _LAST_BACKUP_AT = Date.now();
        try { localStorage.setItem('billApp_lastBackupAt', String(_LAST_BACKUP_AT)); } catch (e) {}
        console.log('[备份] 云端快照成功:', name, APP_DATA.bills.length + '条');
        if (force) showToast('已备份到云端：' + name, 'success');
        updateBackupStatus('最近备份：' + name + '（' + APP_DATA.bills.length + ' 条）');
        return pruneGitHubBackups();
    }).catch(function(e) {
        console.error('[备份] 失败:', e);
        if (force) showToast('云端备份失败：' + (e.message || '网络错误'), 'error');
        else updateBackupStatus('自动备份失败（下次同步后重试）');
        return false;
    }).finally(function() {
        _BACKUP_RUNNING = false;
    });
}

// 只保留最近 _BACKUP_KEEP 份，删除更早的
function pruneGitHubBackups() {
    return _apiFetch('GET', _BACKUP_DIR).then(function(list) {
        if (!Array.isArray(list)) return false;
        var files = list.filter(function(f) {
            return f && f.name && /^backup-.*\.json$/.test(f.name);
        }).sort(function(a, b) {
            return a.name < b.name ? 1 : (a.name > b.name ? -1 : 0); // 新 → 旧
        });
        var old = files.slice(_BACKUP_KEEP);
        updateBackupStatus('云端快照 ' + files.length + ' 份（自动保留最近 ' + _BACKUP_KEEP + ' 份）');
        if (!old.length) return true;
        return old.reduce(function(p, f) {
            return p.then(function() {
                return _apiFetch('DELETE', _BACKUP_DIR + '/' + f.name, {
                    message: 'prune old backup: ' + f.name,
                    sha: f.sha
                }).catch(function() { return null; });
            });
        }, Promise.resolve()).then(function() {
            console.log('[备份] 已清理旧快照 ' + old.length + ' 份');
            return true;
        });
    }).catch(function(e) {
        console.warn('[备份] 清理旧快照失败:', e && e.message);
        return false;
    });
}

// 设置页：读取云端快照状态
function refreshBackupStatus() {
    if (!_SYNC_READY) { updateBackupStatus('未配置 Token，无法备份'); return; }
    updateBackupStatus('正在读取云端快照...');
    _apiFetch('GET', _BACKUP_DIR).then(function(list) {
        var n = Array.isArray(list) ? list.filter(function(f) { return /^backup-.*\.json$/.test(f.name); }).length : 0;
        updateBackupStatus('云端快照 ' + n + ' 份（自动保留最近 ' + _BACKUP_KEEP + ' 份）');
    }).catch(function() {
        updateBackupStatus('读取云端快照失败');
    });
}

// 手动强制拉取（带反馈）
function forceSyncDown() {
    if (!_SYNC_READY) { showToast('同步未启用', 'error'); return; }
    if (_IS_SYNCING) { showToast('同步进行中，请稍候', 'info'); return; }
    console.log('[同步] 手动拉取...');
    showToast('正在从云端拉取...', 'info');
    syncPull().then(function(pulled) {
        if (pulled) {
            console.log('[同步] 手动拉取完成: ' + APP_DATA.bills.length + '条账单');
            showToast('云端数据已同步到本地 (' + APP_DATA.bills.length + '条)', 'success');
        } else {
            console.log('[同步] 手动拉取: 无变化');
            showToast('云端无新数据', 'info');
        }
    }).catch(function(e) {
        console.error('[同步] 手动拉取失败:', e);
        showToast('拉取失败，请检查网络', 'error');
    });
}

// 手动强制推送（带反馈）
function forceSyncUp() {
    if (!_SYNC_READY) { showToast('同步未启用', 'error'); return; }
    if (_IS_SYNCING) { showToast('同步进行中，请稍候', 'info'); return; }
    console.log('[同步] 手动推送... 本地账单' + APP_DATA.bills.length + '条');
    showToast('正在推送到云端...', 'info');
    // 先获取最新SHA，再推送
    _IS_SYNCING = true;
    _apiFetch('GET', _SYNC_PATH).then(function(fileInfo) {
        if (fileInfo && fileInfo.sha) _SYNC_SHA = fileInfo.sha;
        _IS_SYNCING = false;
        return forceSyncPush();
    }).then(function() {
        console.log('[同步] 手动推送完成');
        showToast('已推送到云端 (' + APP_DATA.bills.length + '条)', 'success');
    }).catch(function(e) {
        _IS_SYNCING = false;
        console.error('[同步] 手动推送失败:', e);
        showToast('推送失败: ' + (e.message || '网络错误'), 'error');
    });
}

function forceSyncPush() {
    return new Promise(function(resolve, reject) {
        syncPush().then(resolve).catch(reject);
    });
}

function syncPushDebounced() {
    if (!_SYNC_READY) return;
    updateSyncStatus('同步中...');
    clearTimeout(_PUSH_TIMER);
    _PUSH_TIMER = setTimeout(function() {
        syncPush();
    }, 1500);
}

// 强制推送（用于删除操作，不等待防抖，不因 _IS_SYNCING 静默跳过）
function syncPushForce() {
    if (!_SYNC_READY) return;
    if (_IS_SYNCING) {
        // 正在同步中，等2秒后重试
        setTimeout(function() { syncPushForce(); }, 2000);
        return;
    }
    syncPush();
}

// 清理删除记录（仅作为安全保障，正常情况下由 push/pull 成功后清理）
function _cleanDeletedBills() {
    var changed = false;
    var keys = Object.keys(_deletedBills);
    // 超过7天未确认的删除记录 → 视为废弃，清理
    var sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString();
    keys.forEach(function(id) {
        if (_deletedBills[id] < sevenDaysAgo) {
            delete _deletedBills[id];
            changed = true;
        }
    });
    // 保护性上限：防止内存/存储无限增长
    if (keys.length > 500) {
        // 保留最新的500条
        var sorted = keys.sort(function(a, b) {
            return _deletedBills[a] < _deletedBills[b] ? 1 : -1;
        });
        sorted.slice(500).forEach(function(id) {
            delete _deletedBills[id];
            changed = true;
        });
    }
    if (changed) _saveDeletedBills();
}

// 持久化 _deletedBills
function _saveDeletedBills() {
    _IDB.setItem('billApp_deletedBills', JSON.stringify(_deletedBills)).catch(function() {});
}

function syncPull() {
    if (!_SYNC_READY || _IS_SYNCING) {
        console.log('[同步] 拉取跳过 READY=' + _SYNC_READY + ' SYNCING=' + _IS_SYNCING);
        return Promise.resolve(false);
    }
    console.log('[同步] 拉取中...');
    updateSyncStatus('同步中...');
    return _apiFetch('GET', _SYNC_PATH).then(function(fileInfo) {
        if (!fileInfo) return null;
        // GitHub Contents API 对 >1MB 的文件不内联返回内容（返回 content:'' / encoding:'none'），
        // 此时必须按 sha 走 Git Blobs API（单文件上限 100MB）取回完整内容，
        // 否则会被误判成"云端无数据"（数据其实还在）。
        if ((!fileInfo.content || fileInfo.encoding === 'none') && fileInfo.sha) {
            console.log('[同步] 文件大于1MB，改用 Blobs API 读取 sha=' + fileInfo.sha);
            return _apiFetch('GET', '/repos/' + _SYNC_REPO + '/git/blobs/' + fileInfo.sha).then(function(blob) {
                if (blob && blob.content) {
                    return { content: blob.content, sha: fileInfo.sha, encoding: blob.encoding || 'base64' };
                }
                return fileInfo;
            }).catch(function(e) {
                console.error('[同步] Blobs API 读取失败:', e && e.message ? e.message : e);
                return fileInfo;
            });
        }
        return fileInfo;
    }).then(function(fileInfo) {
        if (!fileInfo || !fileInfo.content) {
            console.log('[同步] 拉取: 云端无数据');
            updateSyncStatus('已连接');  // 连接正常但无数据
            return false;
        }
        var content = decodeURIComponent(escape(atob(fileInfo.content.replace(/\s/g, ''))));
        var hash = _hashCode(content);
        if (hash === _LAST_SYNC_HASH) {
            console.log('[同步] 拉取: 无变化，跳过');
            updateSyncStatus('已同步');  // 已连接且无变化
            return false;
        }
        var cloudData = JSON.parse(content);
        if (!cloudData.bills) {
            console.log('[同步] 拉取: 云端无账单数据');
            updateSyncStatus('已连接');
            return false;
        }
        // 防御：云端三大集合全为空（数据被清空/损坏）时，绝不覆盖本地，改用本地数据修复云端
        var _cBills = (cloudData.bills || []).length;
        var _cAcc = (cloudData.accounts || []).length;
        var _cUsers = (cloudData.billUsers || []).length;
        var _localTotal = APP_DATA.bills.length + APP_DATA.accounts.length + APP_DATA.billUsers.length;
        if (_cBills === 0 && _cAcc === 0 && _cUsers === 0 && _localTotal > 0) {
            console.warn('[同步] 云端数据为空/损坏，跳过覆盖，改用本地数据修复云端');
            updateSyncStatus('已连接');
            syncPush();
            return false;
        }
        var oldBills = APP_DATA.bills.length;
        _SYNC_SHA = fileInfo.sha;
        // 字段级合并账单
        var billMap = {};
        APP_DATA.bills.forEach(function(b) { billMap[b.id] = b; });
        var cloudBillIds = {};
        (cloudData.bills || []).forEach(function(cb) {
            cloudBillIds[cb.id] = true;
            if (!billMap[cb.id]) {
                // 检查是否本地刚删除了此账单（删除时间晚于云端更新时间 → 保留删除）
                var deletedAt = _deletedBills[cb.id];
                if (deletedAt) {
                    var cloudUpdated = cb.updatedAt || '';
                    if (deletedAt > cloudUpdated) {
                        console.log('[同步] 拉取: 跳过已删除的账单 ' + cb.id);
                        return; // 不拉回
                    }
                    // 删除记录太老或云端更新晚，移除删除记录并正常合并
                    delete _deletedBills[cb.id];
                }
                billMap[cb.id] = cb;
            } else {
                mergeBillByFields(billMap[cb.id], cb);
            }
        });
        // 跨设备删除检测：云端明确记录的deletedBills（有设备显式删除了该账单）
        var cloudDeletedBills = cloudData.deletedBills || {};
        var crossRemoved = 0;
        if (cloudDeletedBills && typeof cloudDeletedBills === 'object') {
            Object.keys(cloudDeletedBills).forEach(function(delId) {
                if (billMap[delId]) {
                    var localBill = billMap[delId];
                    var cloudDelTime = cloudDeletedBills[delId];
                    // 云端删除时间晚于本地账单更新时间 → 确认是其他设备删除了
                    if (cloudDelTime > (localBill.updatedAt || '')) {
                        delete billMap[delId];
                        crossRemoved++;
                        console.log('[同步] 跨设备删除: ' + delId);
                    }
                }
            });
            // 将云端的删除记录合并到本地，防止后续pull再拉回
            Object.keys(cloudDeletedBills).forEach(function(delId) {
                if (!_deletedBills[delId] || cloudDeletedBills[delId] > _deletedBills[delId]) {
                    _deletedBills[delId] = cloudDeletedBills[delId];
                }
            });
        }
        if (crossRemoved > 0) console.log('[同步] 跨设备删除共 ' + crossRemoved + '条');
        APP_DATA.bills = Object.values(billMap);
        // 清理已确认的删除记录：云端已不存在的账单 → 删除追踪可安全清除
        var cleanedDeleted = false;
        Object.keys(_deletedBills).forEach(function(delId) {
            if (!cloudBillIds[delId]) {
                // 云端已不存在此账单 → 删除已被确认
                delete _deletedBills[delId];
                cleanedDeleted = true;
                console.log('[同步] 删除已确认: ' + delId);
            }
        });
        if (cleanedDeleted) _saveDeletedBills();
        // 合并账号
        var localAccMap = {};
        APP_DATA.accounts.forEach(function(a) { localAccMap[a.id] = a; });
        (cloudData.accounts || []).forEach(function(ca) {
            if (!localAccMap[ca.id]) {
                localAccMap[ca.id] = ca;
            } else {
                var lt = localAccMap[ca.id].updatedAt || '';
                var ct = ca.updatedAt || '';
                if (ct > lt) {
                    var lp = localAccMap[ca.id].password;
                    localAccMap[ca.id] = ca;
                    if (!ca.password && lp) localAccMap[ca.id].password = lp;
                }
            }
        });
        APP_DATA.accounts = Object.values(localAccMap);
        // 去重：同名账号保留最新的（ID稳定后清理历史脏数据）
        dedupAccounts();
        // 合并账单户
        var localUserMap = {};
        APP_DATA.billUsers.forEach(function(u) { localUserMap[u.id] = u; });
        (cloudData.billUsers || []).forEach(function(cu) {
            if (!localUserMap[cu.id]) {
                localUserMap[cu.id] = cu;
            } else {
                var lt = localUserMap[cu.id].updatedAt || '';
                var ct = cu.updatedAt || '';
                if (ct > lt) localUserMap[cu.id] = cu;
            }
        });
        APP_DATA.billUsers = Object.values(localUserMap);
        // 去重：同名账单户清理多设备同步产生的重复
        dedupBillUsers();
        // 合并框选模板（多设备同步）
        if (cloudData.boxTemplates && Array.isArray(cloudData.boxTemplates)) {
            var localTpls = typeof _boxTemplates !== 'undefined' ? _boxTemplates : [];
            var localTplNames = {};
            localTpls.forEach(function(t) { localTplNames[t.name] = t; });
            cloudData.boxTemplates.forEach(function(ct) {
                if (!ct || !ct.name) return;
                if (!localTplNames[ct.name]) {
                    localTpls.push(ct);
                } else {
                    // 同名：取 createdAt 较大的（更新的覆盖旧的）
                    var localTpl = localTplNames[ct.name];
                    if ((ct.createdAt || '') > (localTpl.createdAt || '')) {
                        var idx = localTpls.indexOf(localTpl);
                        localTpls[idx] = ct;
                    }
                }
            });
            _boxTemplates = localTpls;
            _IDB.setItem('billApp_boxTemplates', JSON.stringify(_boxTemplates));
            if (typeof refreshBoxTemplateSelect === 'function') refreshBoxTemplateSelect();
            console.log('[同步] 合并框选模板: 共' + localTpls.length + '个');
        }
        _LAST_SYNC_HASH = hash;
        saveDataSilent();
        var newBills = APP_DATA.bills.length;
        console.log('[同步] 拉取成功! 本地' + oldBills + '→' + newBills + '条账单, 云端' + (cloudData.bills||[]).length + '条');
        updateSyncStatus('已同步');
        if (APP_DATA.currentAccountId) renderHomeView();
        return true;
    }).catch(function(e) {
        console.error('[同步] 拉取失败:', e.message || e);
        return false;
    });
}

function saveDataSilent() {
    _IDB.setItem('billApp_data', {
        accounts: APP_DATA.accounts,
        billUsers: APP_DATA.billUsers,
        bills: APP_DATA.bills,
    }).catch(function(e) {
        console.error('数据保存失败', e);
    });
}

function startPolling() {
    stopPolling();
    _SYNC_TIMER = setInterval(function() {
        if (_SYNC_READY && APP_DATA.currentAccountId) {
            syncPull();
        }
    }, 15000);
    document.addEventListener('visibilitychange', function() {
        if (!document.hidden && _SYNC_READY && APP_DATA.currentAccountId) {
            syncPull();
        }
    });
}

function stopPolling() {
    if (_SYNC_TIMER) { clearInterval(_SYNC_TIMER); _SYNC_TIMER = null; }
}

// 兼容旧版（Service Worker 缓存的旧 index.html 可能调用这些函数）
function saveGistToken() { return saveSyncUrl(); }
function loadGistToken() { return; }
function testGistToken() { return saveSyncUrl(); }

// 设置页：保存 GitHub Token（存在 IndexedDB 本地，不提交到代码仓库）
function saveSyncUrl() {
    var input = document.getElementById('syncTokenInput');
    if (!input) return;
    var token = (input.value || '').trim();
    if (!token) {
        _SYNC_TOKEN = null;
        _SYNC_READY = false;
        _LAST_SYNC_HASH = '';
        _IDB.removeItem('billApp_syncToken');
        updateSyncStatus('未配置');
        showToast('已清除云同步 Token', 'info');
        return;
    }
    // 先验证 Token 有效性
    _SYNC_TOKEN = token;
    var testHeaders = {
        'Authorization': 'token ' + token,
        'Accept': 'application/vnd.github.v3+json'
    };
    fetch('https://api.github.com/repos/' + _SYNC_REPO, { headers: testHeaders, cache: 'no-store' })
        .then(function(r) {
            if (!r.ok) throw new Error('API ' + r.status);
            return r.json();
        })
        .then(function() {
            _SYNC_READY = true;
            _IDB.setItem('billApp_syncToken', token);
            updateSyncStatus('已连接');
            showToast('Token 有效，云同步已启用！', 'success');
            startPolling();
            syncPush();
            setTimeout(function() { syncPull(); }, 2000);
        })
        .catch(function(err) {
            _SYNC_TOKEN = null;
            _SYNC_READY = false;
            updateSyncStatus('Token无效');
            showToast('Token 无效，请检查后重试', 'error');
        });
}

function autoFillToken() {
    var input = document.getElementById('syncTokenInput');
    if (!input) return;
    input.focus();
    showToast('请输入 GitHub Personal Access Token', 'info');
}

function clearSyncToken() {
    _SYNC_TOKEN = null;
    _SYNC_READY = false;
    _LAST_SYNC_HASH = '';
    _IDB.removeItem('billApp_syncToken');
    updateSyncStatus('未配置');
    var input = document.getElementById('syncTokenInput');
    if (input) input.value = '';
    showToast('已清除同步 Token', 'info');
}

function _hashCode(str) {
    var hash = 0;
    for (var i = 0; i < str.length; i++) {
        var chr = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + chr;
        hash |= 0;
    }
    return hash.toString();
}

function updateSyncStatus(status) {
    var el = document.getElementById('syncStatus');
    if (!el) return;
    el.textContent = status;
    el.className = 'sync-status';
    if (status === '已同步' || status === '已连接') el.className += ' sync-ok';
    else if (status === '同步中...' || status === '验证中...') el.className += ' sync-pending';
    else if (status === '同步失败' || status === '连接失败' || status === 'Token无效') el.className += ' sync-error';
}

// ==================== 数据存储层 (IndexedDB) ====================
window.addEventListener('error', function(e) {
    var msg = e.message || (e.error && e.error.message) || '未知错误';
    console.error('全局错误:', msg, '文件:', e.filename, '行:', e.lineno);
    if (!document.body) return;
    var errDiv = document.getElementById('globalError');
    if (!errDiv) {
        errDiv = document.createElement('div');
        errDiv.id = 'globalError';
        errDiv.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);background:#ff4444;color:#fff;padding:10px 20px;border-radius:8px;z-index:99999;max-width:90%;word-break:break-all;font-size:14px;cursor:pointer;box-shadow:0 4px 12px rgba(255,0,0,0.3);';
        errDiv.onclick = function() { this.remove(); };
        document.body.appendChild(errDiv);
    }
    errDiv.textContent = '应用出错: ' + msg + ' (点击关闭, 请刷新页面)';
});
window.addEventListener('unhandledrejection', function(e) {
    console.error('未处理的Promise错误:', e.reason);
});
const APP_DATA = {
    accounts: [],       // 登录账号 [{id, name, password, role, createdAt}]
    billUsers: [],      // 账单户 [{id, name, color, createdAt}]
    bills: [],          // 账单 [{id, userId, date, type, amount, note, source, createdAt}]
    currentAccountId: null,
};

// ==================== 字段级时间戳（多端同步冲突解决） ====================
var _BILL_FIELDS = ['userId', 'date', 'type', 'amount', 'note', 'source'];

// 初始化一条账单的 fieldTimestamps（新建时调用）
function initBillFieldTimestamps(bill, time) {
    var t = time || new Date().toISOString();
    bill.fieldTimestamps = {};
    _BILL_FIELDS.forEach(function(f) { bill.fieldTimestamps[f] = t; });
}

// 标记账单中哪些字段被修改了（编辑时调用）
function markBillFieldsChanged(bill, fields) {
    if (!bill.fieldTimestamps) initBillFieldTimestamps(bill, bill.updatedAt || undefined);
    var t = new Date().toISOString();
    fields.forEach(function(f) { if (_BILL_FIELDS.indexOf(f) !== -1) bill.fieldTimestamps[f] = t; });
    bill.updatedAt = t;
}

// 设置账单单个字段（自动记录字段时间戳）
function setBillField(bill, field, value) {
    if (!bill.fieldTimestamps) initBillFieldTimestamps(bill, bill.updatedAt || undefined);
    bill[field] = value;
    bill.fieldTimestamps[field] = new Date().toISOString();
    bill.updatedAt = bill.fieldTimestamps[field];
}

// 字段级合并：云端和本地逐字段比较时间戳，各取最新值
function mergeBillByFields(localBill, cloudBill) {
    if (!localBill.fieldTimestamps) initBillFieldTimestamps(localBill, localBill.updatedAt || undefined);
    if (!cloudBill.fieldTimestamps) initBillFieldTimestamps(cloudBill, cloudBill.updatedAt || undefined);
    var lfs = localBill.fieldTimestamps;
    var cfs = cloudBill.fieldTimestamps;
    var hadConflict = false;
    _BILL_FIELDS.forEach(function(field) {
        var lt = lfs[field] || '';
        var ct = cfs[field] || '';
        if (ct > lt) {
            localBill[field] = cloudBill[field];
            lfs[field] = ct;
        } else if (ct && lt && ct !== lt) {
            // 双方都改过这个字段且时间不同 → 云端更新的获胜（ct > lt已处理）
            // 如果 lt > ct，保留本地版本
            hadConflict = true;
        }
    });
    if ((cloudBill.updatedAt || '') > (localBill.updatedAt || '')) {
        localBill.updatedAt = cloudBill.updatedAt;
    }
    return hadConflict;
}

function saveData() {
    var now = new Date().toISOString();
    // 类型保护：确保都是数组，避免脏数据导致崩溃
    if (!Array.isArray(APP_DATA.accounts)) APP_DATA.accounts = [];
    if (!Array.isArray(APP_DATA.billUsers)) APP_DATA.billUsers = [];
    if (!Array.isArray(APP_DATA.bills)) APP_DATA.bills = [];
    // 给所有记录自动加上更新时间戳（缺失时补充）
    APP_DATA.accounts.forEach(function(a) { if (!a.updatedAt) a.updatedAt = now; });
    APP_DATA.billUsers.forEach(function(u) { if (!u.updatedAt) u.updatedAt = now; });
    APP_DATA.bills.forEach(function(b) {
        if (!b.updatedAt) b.updatedAt = now;
        if (!b.fieldTimestamps) initBillFieldTimestamps(b, now);
    });
    
    _IDB.setItem('billApp_data', {
        accounts: APP_DATA.accounts,
        billUsers: APP_DATA.billUsers,
        bills: APP_DATA.bills,
    }).catch(function(e) {
        console.error('数据保存失败', e);
    });
    // 同步到云端
    syncPushDebounced();
}

function loadData() {
    return _IDB.getItem('billApp_data').then(function(data) {
        if (data) {
            APP_DATA.accounts = Array.isArray(data.accounts) ? data.accounts : [];
            APP_DATA.billUsers = Array.isArray(data.billUsers) ? data.billUsers : [];
            APP_DATA.bills = Array.isArray(data.bills) ? data.bills : [];
        }
    }).catch(function(e) {
        console.error('数据加载失败', e);
    }).then(function() {
        // 先清理历史遗留的重复账号和重复账单户
        dedupAccounts();
        dedupBillUsers();
        // 确保至少有默认管理员账号（使用固定ID避免同步时重复）
        if (APP_DATA.accounts.length === 0) {
            APP_DATA.accounts.push({
                id: 'admin_default',
                name: '管理员',
                password: '123456',
                role: 'admin',
                createdAt: new Date().toISOString()
            });
            saveData();
        }
    });
}

function generateId(prefix) {
    return (prefix || 'id') + '_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
}

// ==================== 工具函数 ====================
function showToast(msg, type) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.className = 'toast ' + (type || '') + ' show';
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(function() { toast.className = 'toast'; }, 2500);
}

function openModal(id) {
    document.getElementById(id).classList.add('active');
}
function closeModal(id) {
    document.getElementById(id).classList.remove('active');
}

function formatMoney(val) {
    return Number(val).toFixed(2);
}

// 统一汇总口径（全局唯一）：
//   总收入 = 所有「收入」记录金额之和 + 所有「结余」记录金额之和（结余视同收入）
//   总支出 = 所有「支出」记录金额之和
//   总结余 = 总收入 - 总支出
function calcTotals(bills) {
    var income = 0, expense = 0;
    (bills || []).forEach(function(b) {
        var amt = Number(b.amount) || 0;
        if (b.type === '收入' || b.type === '结余') income += amt;
        else expense += amt;
    });
    return { income: income, expense: expense, balance: income - expense };
}

function formatDate(dateStr) {
    if (!dateStr) return '';
    var d = new Date(dateStr);
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
}

// 录入/导入时间（毫秒时间戳 → "YYYY-MM-DD HH:mm"），缺字段时返回 —
function formatDateTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    var p = function(n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
        ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// ==================== 登录系统 ====================
// 紧急恢复：手动创建默认管理员账号
function emergencyCreateAdmin() {
    if (APP_DATA.accounts.length === 0) {
        APP_DATA.accounts.push({
            id: 'admin_default',
            name: '管理员',
            password: '123456',
            role: 'admin',
            createdAt: new Date().toISOString()
        });
        saveData();
    }
    initLogin();
    var sel = document.getElementById('loginAccountSelect');
    if (sel && sel.options.length > 1) {
        showToast('已创建默认管理员账号，请登录', 'success');
    } else {
        showToast('账号恢复失败，请刷新页面重试', 'error');
    }
}

function initLogin() {
    // 保险：如果账号列表为空，立即创建默认管理员（避免因异步时序问题导致无账号可选）
    if (APP_DATA.accounts.length === 0) {
        APP_DATA.accounts.push({
            id: 'admin_default',
            name: '管理员',
            password: '123456',
            role: 'admin',
            createdAt: new Date().toISOString()
        });
        saveData();
    }
    var sel = document.getElementById('loginAccountSelect');
    sel.innerHTML = '<option value="">-- 选择账号 --</option>';
    APP_DATA.accounts.forEach(function(acc) {
        var opt = document.createElement('option');
        opt.value = acc.id;
        opt.textContent = acc.name + (acc.role === 'admin' ? ' (管理员)' : '');
        sel.appendChild(opt);
    });
    
    // 双重保险：短暂延时后再次检查下拉框，若仍只有占位选项则强制添加管理员
    setTimeout(function() {
        if (sel.options.length <= 1) {
            console.warn('[登录] 下拉框为空，触发紧急恢复');
            if (APP_DATA.accounts.length === 0) {
                APP_DATA.accounts.push({
                    id: 'admin_default',
                    name: '管理员',
                    password: '123456',
                    role: 'admin',
                    createdAt: new Date().toISOString()
                });
                saveData();
            }
            APP_DATA.accounts.forEach(function(acc) {
                if (!Array.from(sel.options).some(function(o) { return o.value === acc.id; })) {
                    var opt = document.createElement('option');
                    opt.value = acc.id;
                    opt.textContent = acc.name + (acc.role === 'admin' ? ' (管理员)' : '');
                    sel.appendChild(opt);
                }
            });
        }
        var emergencyLink = document.getElementById('emergencyCreateAdminLink');
        if (emergencyLink) {
            emergencyLink.style.display = (sel.options.length <= 1) ? 'inline' : 'none';
        }
    }, 100);
    
    // 显示/隐藏紧急创建账号链接
    var emergencyLink = document.getElementById('emergencyCreateAdminLink');
    if (emergencyLink) {
        emergencyLink.style.display = (APP_DATA.accounts.length === 0) ? 'inline' : 'none';
    }
    
    // 恢复上次登录账号和记住的密码
    var lastId = _CACHE.lastAcct;
    var savedCred = _CACHE.cred;
    var autoFillPassword = '';
    var rememberChecked = false;
    if (savedCred) {
        try {
            var cred = typeof savedCred === 'string' ? JSON.parse(savedCred) : savedCred;
            if (cred.id && cred.pw) {
                lastId = cred.id;
                autoFillPassword = atob(cred.pw);
                rememberChecked = true;
            }
        } catch(e) {}
    }
    if (lastId) {
        var exists = APP_DATA.accounts.find(function(a) { return a.id === lastId; });
        if (exists) {
            sel.value = lastId;
            document.getElementById('loginPassword').value = autoFillPassword;
            document.getElementById('loginRemember').checked = rememberChecked;
            // 如果密码已记住且账号密码匹配，自动登录
            if (autoFillPassword && exists.password === autoFillPassword) {
                setTimeout(function() { doLogin(true); }, 300);
                return;
            }
            document.getElementById('loginPassword').focus();
        }
    }
}

// 紧急重置：清除本地 IndexedDB 坏数据并重建默认管理员账号
function resetLocalData() {
    if (!confirm('确定要重置本地数据吗？\n\n将清除 IndexedDB 中的账号/账单户/账单缓存，并重建默认管理员账号（密码 123456）。\n\n注意：云端同步数据不会被删除，重新登录后会自动重新拉取。')) {
        return;
    }
    APP_DATA.accounts = [];
    APP_DATA.billUsers = [];
    APP_DATA.bills = [];
    _IDB.removeItem('billApp_data').then(function() {
        // 重建默认管理员
        APP_DATA.accounts.push({
            id: 'admin_default',
            name: '管理员',
            password: '123456',
            role: 'admin',
            createdAt: new Date().toISOString()
        });
        saveData();
        initLogin();
        showToast('本地数据已重置，已重建管理员账号', 'success');
    }).catch(function(e) {
        console.error('重置失败', e);
        showToast('重置失败: ' + (e.message || e), 'error');
    });
}

function doLogin(auto) {
    var accountId = document.getElementById('loginAccountSelect').value;
    var password = document.getElementById('loginPassword').value;
    var remember = document.getElementById('loginRemember').checked;
    var errEl = document.getElementById('loginError');

    if (!accountId) {
        errEl.textContent = '请选择账号';
        errEl.style.display = 'block';
        return;
    }
    if (!password) {
        errEl.textContent = '请输入密码';
        errEl.style.display = 'block';
        return;
    }

    var account = APP_DATA.accounts.find(function(a) { return a.id === accountId; });
    if (!account) {
        errEl.textContent = '账号不存在';
        errEl.style.display = 'block';
        return;
    }
    if (account.password !== password) {
        errEl.textContent = '密码错误';
        errEl.style.display = 'block';
        return;
    }

    APP_DATA.currentAccountId = accountId;
    // 记住密码：保存账号ID和密码（Base64编码）
    if (remember) {
        var cred = JSON.stringify({ id: accountId, pw: btoa(password) });
        _CACHE.cred = cred;
        _IDB.setItem('billApp_savedCred', cred);
        _CACHE.lastAcct = accountId;
        _IDB.setItem('billApp_lastAccount', accountId);
    } else {
        _CACHE.cred = null;
        _IDB.removeItem('billApp_savedCred');
        _CACHE.lastAcct = accountId;
        _IDB.setItem('billApp_lastAccount', accountId);
    }
    document.getElementById('loginOverlay').style.display = 'none';
    document.getElementById('appMain').style.display = 'block';
    errEl.style.display = 'none';
    if (!auto) {
        showToast('欢迎回来，' + account.name + '！', 'success');
    }
    switchView('home');

    // 登录后全屏
    if (!auto) {
        // 手动登录：利用当前点击的用户手势直接全屏
        var el = document.documentElement;
        if (el.requestFullscreen) { el.requestFullscreen().catch(function(){}); }
        else if (el.webkitRequestFullscreen) { el.webkitRequestFullscreen(); }
        _IDB.setItem('billApp_wasFullscreen', '1');
    } else {
        // 自动登录（刷新/重开页面）：注册一次性交互监听，首次点击/触摸时自动全屏
        var wasFullscreen = _IDB.getItem('billApp_wasFullscreen');
        if (wasFullscreen === '1') {
            (function restoreFullscreen() {
                var trigger = function(e) {
                    document.removeEventListener('click', trigger, false);
                    document.removeEventListener('touchstart', trigger, false);
                    var el2 = document.documentElement;
                    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
                        if (el2.requestFullscreen) { el2.requestFullscreen().catch(function(){}); }
                        else if (el2.webkitRequestFullscreen) { el2.webkitRequestFullscreen(); }
                        _IDB.setItem('billApp_wasFullscreen', '1');
                    }
                };
                document.addEventListener('click', trigger, false);
                document.addEventListener('touchstart', trigger, { passive: true, once: false });
            })();
        }
    }

    // 登录后同步：先拉取云端数据合并，再推送合并结果
    console.log('[同步] 登录后开始同步... 本地账单' + APP_DATA.bills.length + '条');
    syncPull().then(function(pulled) {
        console.log('[同步] 登录拉取:' + (pulled ? '有新数据' : '无变化') + ', 版本=' + new Date().toISOString());
        return syncPush();
    }).then(function(pushed) {
        console.log('[同步] 登录完成, 当前账单' + APP_DATA.bills.length + '条');
        startPolling();
        renderHomeView();
    });
}

// 全屏切换（点击按钮切换全屏/退出全屏）
function toggleFullscreen() {
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        var el = document.documentElement;
        if (el.requestFullscreen) { el.requestFullscreen().catch(function(){});
        } else if (el.webkitRequestFullscreen) { el.webkitRequestFullscreen(); }
        _IDB.setItem('billApp_wasFullscreen', '1');
    } else {
        if (document.exitFullscreen) { document.exitFullscreen();
        } else if (document.webkitExitFullscreen) { document.webkitExitFullscreen(); }
        _IDB.setItem('billApp_wasFullscreen', '0');
    }
}

// 监听全屏变化（用户通过浏览器UI退出全屏时同步状态）
document.addEventListener('fullscreenchange', function() {
    var isFull = !!(document.fullscreenElement || document.webkitFullscreenElement);
    _IDB.setItem('billApp_wasFullscreen', isFull ? '1' : '0');
});
document.addEventListener('webkitfullscreenchange', function() {
    var isFull = !!(document.fullscreenElement || document.webkitFullscreenElement);
    _IDB.setItem('billApp_wasFullscreen', isFull ? '1' : '0');
});

function doLogout() {
    APP_DATA.currentAccountId = null;
    document.getElementById('loginOverlay').style.display = 'flex';
    document.getElementById('appMain').style.display = 'none';
    document.getElementById('loginPassword').value = '';
    // 清除记住的密码，允许更换账号登录
    _CACHE.cred = null;
    _IDB.removeItem('billApp_savedCred');
    document.getElementById('loginRemember').checked = false;
    initLogin();
    showToast('已退出登录');
}

function showForgotPassword() {
    var listEl = document.getElementById('forgotAccountList');
    var html = '<p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px;">以下账号的密码将被重置为 <b>123456</b>：</p>';
    html += '<ul style="list-style:none;padding:0;">';
    APP_DATA.accounts.forEach(function(acc) {
        html += '<li style="padding:6px 0;border-bottom:1px solid #eee;">' +
            '<strong>' + acc.name + '</strong>' +
            (acc.role === 'admin' ? ' <span style="color:#E65100;">(管理员)</span>' : '') +
            '</li>';
    });
    html += '</ul>';
    listEl.innerHTML = html;
    openModal('forgotPasswordModal');
}

function resetAllPasswords() {
    APP_DATA.accounts.forEach(function(acc) {
        acc.password = '123456';
    });
    _CACHE.cred = null;
    _IDB.removeItem('billApp_savedCred').then(function() {
        return saveData();
    }).then(function() {
        closeModal('forgotPasswordModal');
        document.getElementById('loginPassword').value = '';
        document.getElementById('loginRemember').checked = false;
        showToast('密码已重置为 123456，请登录', 'success');
    }).catch(function() {
        showToast('重置失败，请刷新后重试', 'error');
    });
}

// ==================== 视图切换 ====================
function switchView(view) {
    document.querySelectorAll('.view').forEach(function(v) { v.classList.remove('active'); });
    var target = document.getElementById('view-' + view);
    if (target) target.classList.add('active');

    if (view === 'home') {
        renderHomeView();
    } else if (view === 'settings') {
        renderSettingsView();
    }
}

// ==================== 主页视图 ====================
// 当前时间筛选模式：'month' | 'year' | 'day' | 'custom'
var _currentTimeMode = 'month';
// 分页状态
var _currentPage = 1;
var _pageSize = 100;
var _totalFiltered = 0;

// 筛选条件变更时重置页码
function onFilterChange() {
    _currentPage = 1;
    renderHomeView();
}

function setTimeMode(mode) {
    _currentTimeMode = mode;
    // 更新按钮激活状态
    document.querySelectorAll('.time-mode-btn').forEach(function(btn) {
        btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
    });
    // 显示/隐藏对应输入组
    document.getElementById('timeModeMonth').style.display = (mode === 'month' ? '' : 'none');
    document.getElementById('timeModeYear').style.display = (mode === 'year' ? '' : 'none');
    document.getElementById('timeModeDay').style.display = (mode === 'day' ? '' : 'none');
    document.getElementById('timeModeCustom').style.display = (mode === 'custom' ? '' : 'none');
    _currentPage = 1;
    renderHomeView();
}

function getFilterDateRange() {
    if (_currentTimeMode === 'month') {
        var y = document.getElementById('homeMonthYear').value;
        var m = document.getElementById('homeMonthMonth').value;
        if (y && m) {
            var lastDay = new Date(parseInt(y), parseInt(m), 0).getDate();
            return { from: y + '-' + m.padStart(2, '0') + '-01', to: y + '-' + m.padStart(2, '0') + '-' + lastDay };
        }
    } else if (_currentTimeMode === 'year') {
        var y = document.getElementById('homeYear').value;
        if (y) {
            return { from: y + '-01-01', to: y + '-12-31' };
        }
    } else if (_currentTimeMode === 'day') {
        var d = document.getElementById('homeDay').value;
        if (d) {
            return { from: d, to: d };
        }
    } else {
        return { from: document.getElementById('homeDateFrom').value, to: document.getElementById('homeDateTo').value };
    }
    return { from: '', to: '' };
}

function renderHomeView() {
    ensureHomeTableHeader();
    initColumnResize();
    var searchKw = '';
    var filterUser = document.getElementById('homeUserFilter').value;

    // 更新筛选下拉
    var userFilter = document.getElementById('homeUserFilter');
    if (userFilter.options.length <= 1) {
        userFilter.innerHTML = '<option value="all">全部账单户</option>';
        APP_DATA.billUsers.forEach(function(u) {
            var opt = document.createElement('option');
            opt.value = u.id;
            opt.textContent = u.name;
            userFilter.appendChild(opt);
        });
    }

    // 填充年月下拉框
    populateTimeSelects();

    // 获取当前时间筛选范围
    var range = getFilterDateRange();
    var dateFrom = range.from;
    var dateTo = range.to;

    // 类型筛选（收入/支出/结余）：只作用于下方列表，不改变上方"全年汇总"卡片口径
    var filterType = 'all';
    var typeFilterEl = document.getElementById('homeTypeFilter');
    if (typeFilterEl) filterType = typeFilterEl.value || 'all';

    // 筛选账单
    var filtered = APP_DATA.bills.filter(function(b) {
        if (filterUser !== 'all' && b.userId !== filterUser) return false;
        if (dateFrom && b.date < dateFrom) return false;
        if (dateTo && b.date > dateTo) return false;
        return true;
    });

    // 汇总口径：账单户 + 时间（不受类型筛选影响，保证收入/支出/结余三项都成立）
    var sumBills = filtered.slice();
    if (filterType !== 'all') {
        filtered = filtered.filter(function(b) { return b.type === filterType; });
    }

    // 关键词搜索（金额/备注/类型/来源/日期/账单户）：只作用于下方列表，不改变汇总口径
    var searchEl = document.getElementById('homeSearchInput');
    var kw = (searchEl ? (searchEl.value || '') : '').trim().toLowerCase();
    searchKw = kw;
    if (kw) {
        filtered = filtered.filter(function(b) {
            var u = APP_DATA.billUsers.find(function(x) { return x.id === b.userId; });
            var hay = [
                (b.note || ''), (b.type || ''), (b.source || ''),
                formatDate(b.date), String(b.amount), formatMoney(b.amount),
                u ? u.name : ''
            ].join(' ').toLowerCase();
            return hay.indexOf(kw) !== -1;
        });
    }

    // 排序：按日期降序
    filtered.sort(function(a, b) { return b.date.localeCompare(a.date) || b.createdAt - a.createdAt; });

    // 分页切片
    _totalFiltered = filtered.length;
    var totalPages = Math.ceil(_totalFiltered / _pageSize) || 1;
    if (_currentPage > totalPages) _currentPage = totalPages;
    var start = (_currentPage - 1) * _pageSize;
    var pageBills = filtered.slice(start, start + _pageSize);

    // 计算当年数据（受账单户影响，不受时间模式影响）
    var currentYear = new Date().getFullYear().toString();
    var yearBills = APP_DATA.bills.filter(function(b) {
        if (b.date < currentYear + '-01-01' || b.date > currentYear + '-12-31') return false;
        if (filterUser !== 'all' && b.userId !== filterUser) return false;
        return true;
    });
    var yearSum = calcTotals(yearBills);
    var yearIncome = yearSum.income, yearExpense = yearSum.expense, yearTotalBalance = yearSum.balance;

    // 当前视图筛选汇总（受账单户+时间模式双重影响，不含类型筛选）
    var viewSum = calcTotals(sumBills);
    var totalIncome = viewSum.income, totalExpense = viewSum.expense, balance = viewSum.balance;

    // 判断是否有时间筛选（按月/按年/按日/自定义造成数据范围缩小）
    var hasTimeFilter = (dateFrom !== '' || dateTo !== '');

    // 筛选小字：有时间筛选且数据与年总额不同时，展示筛选汇总
    var filterSubText = '';
    if (hasTimeFilter && (yearTotalBalance !== balance || yearIncome !== totalIncome || yearExpense !== totalExpense)) {
        filterSubText = '<div style="margin-top:8px;text-align:center;font-size:12px;color:#888;white-space:nowrap;">' +
            '筛选结果：收入 ¥' + formatMoney(totalIncome) + ' · 支出 ¥' + formatMoney(totalExpense) + ' · 结余 ¥' + formatMoney(balance) +
        '</div>';
    }
    // 类型筛选生效时给出明确提示（避免误以为数据丢了）
    if (filterType !== 'all') {
        filterSubText += '<div style="margin-top:6px;text-align:center;font-size:12px;color:#888;white-space:nowrap;">' +
            '列表已筛选：仅显示「' + filterType + '」，共 ' + filtered.length + ' 条' +
        '</div>';
    }
    // 关键词搜索提示
    if (searchKw) {
        filterSubText += '<div style="margin-top:6px;text-align:center;font-size:12px;color:#888;white-space:nowrap;">' +
            '搜索「' + (searchEl ? searchEl.value.trim() : '') + '」命中 ' + filtered.length + ' 条' +
        '</div>';
    }

    // 渲染汇总卡片（主数据始终为当年额度，受账单户影响）
    document.getElementById('summaryCards').innerHTML =
        '<div class="summary-card">' +
            '<div class="card-icon">📊</div>' +
            '<div class="card-label">总结余（全年）</div>' +
            '<div class="card-value balance">¥' + formatMoney(yearTotalBalance) + '</div>' +
        '</div>' +
        '<div class="summary-card">' +
            '<div class="card-icon">📈</div>' +
            '<div class="card-label">总收入（全年）</div>' +
            '<div class="card-value income">¥' + formatMoney(yearIncome) + '</div>' +
        '</div>' +
        '<div class="summary-card">' +
            '<div class="card-icon">📉</div>' +
            '<div class="card-label">总支出（全年）</div>' +
            '<div class="card-value expense">¥' + formatMoney(yearExpense) + '</div>' +
        '</div>' +
        '<div class="summary-card">' +
            '<div class="card-icon">📋</div>' +
            '<div class="card-label">账单数</div>' +
            '<div class="card-value" style="color:var(--text);">' + filtered.length + ' 条</div>' +
        '</div>' + filterSubText;

    // 最近一次导入的补救条（更改账单户 / 撤回本次导入）
    renderLastImportBar();

    // 渲染表格
    var tbody = document.getElementById('homeBillTbody');
    var emptyEl = document.getElementById('homeEmpty');

    if (filtered.length === 0) {
        tbody.innerHTML = '';
        emptyEl.style.display = 'block';
    } else {
        emptyEl.style.display = 'none';
        var html = '';
        pageBills.forEach(function(b) {
            var user = APP_DATA.billUsers.find(function(u) { return u.id === b.userId; });
            var userName = user ? user.name : '未知';
            var userColor = user ? user.color : '#999';
            var amountClass = b.type === '收入' ? 'amount-income' : (b.type === '结余' ? 'amount-balance' : 'amount-expense');
            var sourceClass = '';
            if (b.source && b.source.includes('微信')) sourceClass = 'wechat';
            else if (b.source && b.source.includes('支付宝')) sourceClass = 'alipay';
            else if (b.source && b.source.includes('OCR')) sourceClass = 'ocr';
            else if (b.source && b.source.includes('Excel')) sourceClass = 'excel';

            html += '<tr data-id="' + b.id + '">' +
                '<td class="col-check" style="display:none;"><input type="checkbox" class="bill-checkbox" data-id="' + b.id + '"></td>' +
                '<td>' + formatDate(b.date) + '</td>' +
                '<td><span class="user-badge" style="background:' + userColor + ';">' + userName + '</span></td>' +
                '<td>' + b.type + '</td>' +
                '<td class="' + amountClass + '">¥' + formatMoney(b.amount) + '</td>' +
                '<td class="note-cell" title="' + (b.note || '') + '" onclick="openDetailModal(\'' + b.id + '\')">' + (b.note || '-') + '</td>' +
                '<td><span class="source-badge ' + sourceClass + '">' + (b.source || '手动') + '</span></td>' +
                '<td><div class="action-btns">' +
                    '<button class="btn-view" onclick="openDetailModal(\'' + b.id + '\')">查看</button>' +
                    '<button class="btn-edit" onclick="openEditBillModal(\'' + b.id + '\')">编辑</button>' +
                    '<button class="btn-delete" onclick="deleteBill(\'' + b.id + '\')">删除</button>' +
                '</div></td>' +
                '<td class="created-cell">' + formatDateTime(b.createdAt) + '</td>' +
                '</tr>';
        });
        tbody.innerHTML = html;
    }

    // 渲染分页控件
    renderPagination();

    // 重置批量操作状态
    cancelBatchAction();
}

// ==================== 分页控件 ====================
function renderPagination() {
    var container = document.getElementById('paginationBar');
    if (!container) return;
    
    var totalPages = Math.ceil(_totalFiltered / _pageSize) || 1;
    
    if (_totalFiltered <= _pageSize) {
        container.style.display = 'none';
        return;
    }
    container.style.display = 'flex';
    
    var html = '';
    
    // 左侧：总条数 + 每页条数
    html += '<div class="pagination-info">';
    html += '<span>共 <strong>' + _totalFiltered + '</strong> 条</span>';
    html += '<select class="page-size-select" onchange="changePageSize(this.value)">';
    var sizes = [20, 50, 100, 500, 1000, 3000];
    sizes.forEach(function(s) {
        html += '<option value="' + s + '"' + (_pageSize === s ? ' selected' : '') + '>每页 ' + s + ' 条</option>';
    });
    html += '</select>';
    html += '</div>';
    
    // 右侧：页码按钮
    html += '<div class="pagination-btns">';
    
    // 上一页
    html += '<button class="page-btn" onclick="goToPage(' + (_currentPage - 1) + ')"' + (_currentPage <= 1 ? ' disabled' : '') + '>‹ 上一页</button>';
    
    // 页码计算：始终显示首尾，中间最多5个
    var pages = [];
    if (totalPages <= 7) {
        for (var i = 1; i <= totalPages; i++) pages.push(i);
    } else {
        pages.push(1);
        if (_currentPage > 3) pages.push('...');
        var left = Math.max(2, _currentPage - 1);
        var right = Math.min(totalPages - 1, _currentPage + 1);
        if (_currentPage <= 3) right = Math.max(right, 4);
        if (_currentPage >= totalPages - 2) left = Math.min(left, totalPages - 3);
        for (var j = left; j <= right; j++) pages.push(j);
        if (_currentPage < totalPages - 2) pages.push('...');
        pages.push(totalPages);
    }
    
    pages.forEach(function(p) {
        if (p === '...') {
            html += '<span class="page-ellipsis">...</span>';
        } else {
            html += '<button class="page-btn' + (p === _currentPage ? ' active' : '') + '" onclick="goToPage(' + p + ')">' + p + '</button>';
        }
    });
    
    // 下一页
    html += '<button class="page-btn" onclick="goToPage(' + (_currentPage + 1) + ')"' + (_currentPage >= totalPages ? ' disabled' : '') + '>下一页 ›</button>';
    
    html += '</div>';
    
    container.innerHTML = html;
}

function goToPage(page) {
    var totalPages = Math.ceil(_totalFiltered / _pageSize) || 1;
    if (page < 1 || page > totalPages) return;
    _currentPage = page;
    renderHomeView();
    // 滚动到表格顶部
    var tableEl = document.getElementById('homeBillTable');
    if (tableEl) tableEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function changePageSize(size) {
    _pageSize = parseInt(size);
    _currentPage = 1;
    renderHomeView();
}

// ==================== 列宽拖拽调整 ====================
var _colResizeInitialized = false;

// 各列默认宽度
var COLUMN_DEFAULTS = {
    check: 36,
    date: 105,
    user: 90,
    type: 60,
    amount: 100,
    note: 200,
    source: 80,
    action: 130,
    created: 132
};

// 汇总页表头的唯一来源（顺序+文案）：防止浏览器缓存了旧 index.html 时表头与内容列错位
var HOME_TABLE_COLUMNS = [
    { key: 'check',   label: '',       cls: 'col-check', hidden: true, checkAll: true },
    { key: 'date',    label: '日期' },
    { key: 'user',    label: '账单户' },
    { key: 'type',    label: '类型' },
    { key: 'amount',  label: '金额' },
    { key: 'note',    label: '备注' },
    { key: 'source',  label: '来源' },
    { key: 'action',  label: '操作',   cls: 'col-action' },
    { key: 'created', label: '导入日期' }
];

function ensureHomeTableHeader() {
    var table = document.getElementById('homeBillTable');
    if (!table) return;
    var row = table.querySelector('thead tr');
    if (!row) return;

    var cur = Array.prototype.map.call(row.children, function(th) {
        return (th.getAttribute('data-col') || '') + '|' + th.textContent.trim();
    });
    var want = HOME_TABLE_COLUMNS.map(function(c) { return c.key + '|' + (c.label || ''); });
    var same = cur.length === want.length && cur.every(function(v, i) { return v === want[i]; });
    if (same) return;

    var html = '';
    HOME_TABLE_COLUMNS.forEach(function(c) {
        var attrs = ' data-col="' + c.key + '"';
        if (c.checkAll) attrs += ' id="colCheckTh"';
        if (c.cls) attrs += ' class="' + c.cls + '"';
        if (c.hidden) attrs += ' style="display:none;"';
        html += '<th' + attrs + '>' +
            (c.checkAll
                ? '<input type="checkbox" id="selectAllCheckbox" onchange="toggleSelectAll(this)">'
                : c.label) +
            '</th>';
    });
    row.innerHTML = html;

    // 表头重建后列宽需按新表头重新生成
    var colgroup = table.querySelector('colgroup.col-resize-group');
    if (colgroup) colgroup.innerHTML = '';
    _colResizeInitialized = false;
    initColumnResize();
}

function getColWidthsKey() {
    var accId = APP_DATA.currentAccountId || 'default';
    return 'billColWidths_' + accId;
}

function loadColumnWidths() {
    // 优先从缓存读取（已在 init 时预加载）
    var cachedWidths = _COL_WIDTH_CACHE[getColWidthsKey()];
    if (cachedWidths) return cachedWidths;
    // 回退：同步读取缓存
    try {
        var raw = _COL_WIDTH_CACHE[getColWidthsKey()];
        return raw ? raw : {};
    } catch (e) { return {}; }
}

function saveColumnWidths() {
    var table = document.getElementById('homeBillTable');
    if (!table) return;
    var cols = table.querySelectorAll('colgroup.col-resize-group col');
    var widths = {};
    cols.forEach(function(col) {
        var key = col.getAttribute('data-col');
        if (key) widths[key] = parseInt(col.style.width) || COLUMN_DEFAULTS[key] || 80;
    });
    _COL_WIDTH_CACHE[getColWidthsKey()] = widths;
    try {
        _IDB.setItem(getColWidthsKey(), JSON.stringify(widths)).catch(function(e) {});
    } catch (e) {}
}

function initColumnResize() {
    if (_colResizeInitialized) return;
    var table = document.getElementById('homeBillTable');
    if (!table) return;

    var ths = table.querySelectorAll('thead th');
    var colgroup = table.querySelector('colgroup.col-resize-group');
    if (!colgroup || colgroup.children.length > 0) {
        // 已初始化或 colgroup 不存在
        if (colgroup && colgroup.children.length > 0) {
            _colResizeInitialized = true;
            return;
        }
        return;
    }

    var savedWidths = loadColumnWidths();

    ths.forEach(function(th, i) {
        var colKey = th.getAttribute('data-col') || ('col' + i);
        var defaultWidth = COLUMN_DEFAULTS[colKey] || 80;
        var width = savedWidths[colKey] || defaultWidth;

        // 创建 col 元素
        var col = document.createElement('col');
        col.style.width = width + 'px';
        col.setAttribute('data-col', colKey);
        // check 列默认隐藏
        if (colKey === 'check') col.style.display = 'none';
        colgroup.appendChild(col);

        // 最后一列(操作)不加拖拽手柄
        if (i < ths.length - 1) {
            var handle = document.createElement('div');
            handle.className = 'col-resize-handle';
            th.appendChild(handle);

            (function(idx, colEl) {
                handle.addEventListener('mousedown', function(e) {
                    e.preventDefault();
                    e.stopPropagation();
                    startColResize(e, idx, colEl);
                });
            })(i, col);
        }
    });

    _colResizeInitialized = true;
}

function startColResize(e, colIndex, colEl) {
    var table = document.getElementById('homeBillTable');
    var allCols = table.querySelectorAll('colgroup.col-resize-group col');
    var nextCol = allCols[colIndex + 1];

    var startX = e.clientX;
    var startWidth = colEl.offsetWidth;
    var nextStartWidth = nextCol ? nextCol.offsetWidth : 0;
    var minWidth = 36;

    // 全屏遮罩防止文本选中
    var overlay = document.createElement('div');
    overlay.className = 'col-resize-overlay';
    document.body.appendChild(overlay);

    var handle = e.target.closest('.col-resize-handle');
    if (handle) handle.classList.add('active');

    function onMouseMove(ev) {
        var delta = ev.clientX - startX;
        var newWidth = Math.max(minWidth, startWidth + delta);
        colEl.style.width = newWidth + 'px';
        if (nextCol) {
            var newNextWidth = Math.max(minWidth, nextStartWidth - delta);
            nextCol.style.width = newNextWidth + 'px';
        }
    }

    function onMouseUp() {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        overlay.remove();
        if (handle) handle.classList.remove('active');
        saveColumnWidths();
    }

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
}

function populateTimeSelects() {
    // 找出所有账单的日期范围
    var years = [];
    var now = new Date();
    var thisYear = now.getFullYear();
    // 从数据中找最早和最晚年份
    APP_DATA.bills.forEach(function(b) {
        if (b.date) {
            var y = parseInt(b.date.substring(0, 4));
            if (y && years.indexOf(y) === -1) years.push(y);
        }
    });
    if (years.indexOf(thisYear) === -1) years.push(thisYear);
    years.sort(function(a, b) { return b - a; });
    if (years.length === 0) years.push(thisYear);

    // 按钮模式中的年份下拉
    var ymSel = document.getElementById('homeMonthYear');
    if (ymSel && ymSel.options.length === 0) {
        years.forEach(function(y) {
            var opt = document.createElement('option');
            opt.value = y;
            opt.textContent = y + ' 年';
            ymSel.appendChild(opt);
        });
        ymSel.value = thisYear;
    }

    // 月份下拉
    var mmSel = document.getElementById('homeMonthMonth');
    if (mmSel && mmSel.options.length === 0) {
        for (var i = 1; i <= 12; i++) {
            var opt = document.createElement('option');
            opt.value = i;
            opt.textContent = i + ' 月';
            mmSel.appendChild(opt);
        }
        mmSel.value = now.getMonth() + 1;
    }

    // 按年模式的下拉
    var ySel = document.getElementById('homeYear');
    if (ySel && ySel.options.length === 0) {
        years.forEach(function(y) {
            var opt = document.createElement('option');
            opt.value = y;
            opt.textContent = y + ' 年';
            ySel.appendChild(opt);
        });
        ySel.value = thisYear;
    }
}

function resetHomeFilter() {
    document.getElementById('homeUserFilter').value = 'all';
    var typeSel = document.getElementById('homeTypeFilter');
    if (typeSel) typeSel.value = 'all';
    var searchSel = document.getElementById('homeSearchInput');
    if (searchSel) searchSel.value = '';
    document.getElementById('homeDateFrom').value = '';
    document.getElementById('homeDateTo').value = '';
    var now = new Date();
    var ymSel = document.getElementById('homeMonthYear');
    var mmSel = document.getElementById('homeMonthMonth');
    if (ymSel) ymSel.value = now.getFullYear();
    if (mmSel) mmSel.value = now.getMonth() + 1;
    setTimeMode('month');
}

// ==================== 账单详情弹窗 ====================
function openDetailModal(billId) {
    var b = APP_DATA.bills.find(function(x) { return x.id === billId; });
    if (!b) return;
    var user = APP_DATA.billUsers.find(function(u) { return u.id === b.userId; });
    var userName = user ? user.name : '未知';
    document.getElementById('detailContent').innerHTML =
        '<div style="font-size:14px;line-height:2;">' +
            '<p><strong>日期：</strong>' + formatDate(b.date) + '</p>' +
            '<p><strong>账单户：</strong>' + userName + '</p>' +
            '<p><strong>类型：</strong>' + b.type + '</p>' +
            '<p><strong>金额：</strong><span style="color:' + (b.type === '收入' ? 'var(--success)' : (b.type === '结余' ? 'var(--primary)' : 'var(--danger)')) + ';font-weight:700;">¥' + formatMoney(b.amount) + '</span></p>' +
            '<p><strong>备注：</strong>' + (b.note || '-') + '</p>' +
            '<p><strong>来源：</strong>' + (b.source || '手动录入') + '</p>' +
        '</div>';
    document.getElementById('detailModal')._billId = billId;
    openModal('detailModal');
}

function closeDetailModal() {
    closeModal('detailModal');
}

// ==================== 编辑账单弹窗 ====================
function openEditBillModal(billId) {
    var b = APP_DATA.bills.find(function(x) { return x.id === billId; });
    if (!b) return;

    // 填充账单户下拉
    var sel = document.getElementById('editBillUser');
    sel.innerHTML = '<option value="">-- 请选择账单户 --</option>';
    APP_DATA.billUsers.forEach(function(u) {
        var opt = document.createElement('option');
        opt.value = u.id;
        opt.textContent = u.name;
        if (u.id === b.userId) opt.selected = true;
        sel.appendChild(opt);
    });

    document.getElementById('editBillDate').value = b.date;
    document.getElementById('editBillType').value = b.type;
    document.getElementById('editBillAmount').value = b.amount;
    document.getElementById('editBillNote').value = b.note || '';
    document.getElementById('editBillSource').value = b.source || '';
    document.getElementById('editBillModal')._billId = billId;
    openModal('editBillModal');
}

function closeEditBillModal() {
    closeModal('editBillModal');
}

function saveEditBill() {
    var billId = document.getElementById('editBillModal')._billId;
    var b = APP_DATA.bills.find(function(x) { return x.id === billId; });
    if (!b) return;

    var userId = document.getElementById('editBillUser').value;
    if (!userId) { showToast('请选择账单户', 'error'); return; }

    // 记录修改前值，用于精确追踪变更字段
    var old = { userId: b.userId, date: b.date, type: b.type, amount: b.amount, note: b.note || '', source: b.source || '' };
    
    b.userId = userId;
    b.date = document.getElementById('editBillDate').value;
    b.type = document.getElementById('editBillType').value;
    var amount = parseFloat(document.getElementById('editBillAmount').value);
    if (isNaN(amount) || amount === 0) { showToast('请输入有效金额', 'error'); return; }
    if (b.type !== '结余' && amount < 0) { showToast('支出/收入金额不能为负数', 'error'); return; }
    b.amount = amount;
    b.note = document.getElementById('editBillNote').value;
    b.source = document.getElementById('editBillSource').value;
    
    // 精确标记实际变更的字段
    var changed = [];
    if (old.userId !== b.userId) changed.push('userId');
    if (old.date !== b.date) changed.push('date');
    if (old.type !== b.type) changed.push('type');
    if (old.amount !== b.amount) changed.push('amount');
    if (String(old.note) !== String(b.note || '')) changed.push('note');
    if (String(old.source) !== String(b.source || '')) changed.push('source');
    if (changed.length > 0) markBillFieldsChanged(b, changed);
    
    saveData();
    closeEditBillModal();
    renderHomeView();
    showToast('账单已更新', 'success');
}

// ==================== 删除账单 ====================
function deleteBill(billId) {
    if (!confirm('确定要删除这条账单吗？此操作不可恢复。')) return;
    // 记录删除时间，用于防止同步拉回
    _deletedBills[billId] = new Date().toISOString();
    _saveDeletedBills();
    APP_DATA.bills = APP_DATA.bills.filter(function(b) { return b.id !== billId; });
    saveData();
    // 立即强制推送，确保删除操作同步到云端
    syncPushForce();
    renderHomeView();
    showToast('账单已删除', 'success');
}

// ==================== 导出功能 ====================
var _exportDropdownOpen = false;

function getFilteredBillsForExport() {
    var filterUser = document.getElementById('homeUserFilter').value;
    
    // 优先使用导出下拉中的日期范围
    var expFrom = document.getElementById('exportDateFrom').value || 
                  document.getElementById('exportDateFrom2').value;
    var expTo = document.getElementById('exportDateTo').value || 
                document.getElementById('exportDateTo2').value;
    
    var dateFrom, dateTo;
    if (expFrom || expTo) {
        dateFrom = expFrom;
        dateTo = expTo;
    } else {
        var range = getFilterDateRange();
        dateFrom = range.from;
        dateTo = range.to;
    }

    return APP_DATA.bills.filter(function(b) {
        if (filterUser !== 'all' && b.userId !== filterUser) return false;
        if (dateFrom && b.date < dateFrom) return false;
        if (dateTo && b.date > dateTo) return false;
        return true;
    }).sort(function(a, b) { return b.date.localeCompare(a.date) || b.createdAt - a.createdAt; });
}

function toggleExportMenu() {
    var menu = document.getElementById('exportDropdown') || document.getElementById('exportDropdown2');
    if (!menu) return;
    _exportDropdownOpen = !_exportDropdownOpen;
    menu.style.display = _exportDropdownOpen ? 'block' : 'none';

    // 自动填入账单的日期范围（取最近录入日期的账单范围，而非全部历史）
    if (_exportDropdownOpen && APP_DATA.bills && APP_DATA.bills.length > 0) {
        var today = new Date();
        // 找到最近一次录入的日期（按 createdAt）
        var newestCreatedAt = '';
        APP_DATA.bills.forEach(function(b) {
            if ((b.createdAt || '') > newestCreatedAt) newestCreatedAt = b.createdAt || '';
        });
        var minDate, maxDate;
        if (newestCreatedAt) {
            // 取最近录入日期当天的所有账单，用它们的日期范围
            var newestDay = new Date(newestCreatedAt);
            var dayStart = new Date(newestDay.getFullYear(), newestDay.getMonth(), newestDay.getDate()).getTime();
            var dayEnd = new Date(newestDay.getFullYear(), newestDay.getMonth(), newestDay.getDate() + 1).getTime();
            var recentBills = APP_DATA.bills.filter(function(b) {
                var c = b.createdAt;
                if (typeof c === 'string') c = new Date(c).getTime();
                if (!c) return false;
                return c >= dayStart && c < dayEnd;
            });
            if (recentBills.length > 0) {
                var dates = recentBills.map(function(b) { return b.date; }).filter(Boolean).sort();
                minDate = dates[0];
                maxDate = dates[dates.length - 1];
            }
        }
        // 兜底：用全部历史范围
        if (!minDate) {
            var allDates = APP_DATA.bills.map(function(b) { return b.date; }).filter(Boolean).sort();
            minDate = allDates[0];
            maxDate = allDates[allDates.length - 1];
        }
        // 结束日期不超过今天
        if (maxDate > today.toISOString().split('T')[0]) maxDate = today.toISOString().split('T')[0];
        // 两个导出下拉的日期输入框，每次打开都刷新为智能默认值
        var from1 = document.getElementById('exportDateFrom');
        var to1 = document.getElementById('exportDateTo');
        var from2 = document.getElementById('exportDateFrom2');
        var to2 = document.getElementById('exportDateTo2');
        if (from1) from1.value = minDate;
        if (to1) to1.value = maxDate;
        if (from2) from2.value = minDate;
        if (to2) to2.value = maxDate;
    }
}

function closeExportMenu(e) {
    if (_exportDropdownOpen && e && !e.target.closest('.export-btn-wrapper')) {
        var m1 = document.getElementById('exportDropdown');
        var m2 = document.getElementById('exportDropdown2');
        if (m1) m1.style.display = 'none';
        if (m2) m2.style.display = 'none';
        _exportDropdownOpen = false;
    }
}

// 导出为表格（XLSX）
function exportAsXLSX() {
    closeExportMenu();
    var bills = getFilteredBillsForExport();
    if (bills.length === 0) { showToast('没有可导出的账单', 'error'); return; }

    var data = bills.map(function(b) {
        var user = APP_DATA.billUsers.find(function(u) { return u.id === b.userId; });
        return {
            '日期': b.date,
            '账单户': user ? user.name : '',
            '类型': b.type,
            '金额': b.amount,
            '备注': b.note || '',
            '来源': b.source || ''
        };
    });

    var wb = XLSX.utils.book_new();
    var ws = XLSX.utils.json_to_sheet(data);
    // 设置列宽
    ws['!cols'] = [
        { wch: 12 }, { wch: 10 }, { wch: 6 }, { wch: 12 }, { wch: 30 }, { wch: 10 }
    ];
    XLSX.utils.book_append_sheet(wb, ws, '账单');
    XLSX.writeFile(wb, '梯众楼梯流水账_' + new Date().toISOString().split('T')[0] + '.xlsx');
    showToast('表格导出成功', 'success');
}

// 导出为 PDF（通过浏览器打印）
function exportAsPDF() {
    closeExportMenu();
    var bills = getFilteredBillsForExport();
    if (bills.length === 0) { showToast('没有可导出的账单', 'error'); return; }

    var printWindow = window.open('', '_blank', 'width=800,height=600');
    if (!printWindow) {
        showToast('请允许弹出窗口以导出PDF', 'error');
        return;
    }

    var sum = calcTotals(bills);
    var totalIncome = sum.income, totalExpense = sum.expense;
    var rows = '';
    bills.forEach(function(b) {
        var user = APP_DATA.billUsers.find(function(u) { return u.id === b.userId; });
        var userName = user ? user.name : '';
        var typeClass = b.type === '收入' ? 'color:#00b894' : (b.type === '结余' ? 'color:#4A90D9' : 'color:#e17055');
        rows += '<tr>' +
            '<td>' + b.date + '</td>' +
            '<td>' + userName + '</td>' +
            '<td style="' + typeClass + '">' + b.type + '</td>' +
            '<td style="' + typeClass + ';font-weight:bold">¥' + b.amount.toFixed(2) + '</td>' +
            '<td>' + (b.note || '-') + '</td>' +
            '<td>' + (b.source || '') + '</td>' +
            '</tr>';
    });

    printWindow.document.write('<!DOCTYPE html><html><head><meta charset="UTF-8"><title>账单导出</title>' +
        '<style>body{font-family:"Microsoft YaHei",sans-serif;padding:20px;color:#333}' +
        'h1{text-align:center;margin-bottom:5px;font-size:20px}h3{text-align:center;color:#666;margin-top:0;margin-bottom:20px;font-weight:normal}' +
        '.summary{margin-bottom:20px;display:flex;justify-content:center;gap:24px;flex-wrap:wrap}' +
        '.summary span{padding:6px 16px;border-radius:6px;background:#f5f5f5;font-size:14px}' +
        'table{width:100%;border-collapse:collapse;margin-top:10px}' +
        'th,td{border:1px solid #ddd;padding:8px 12px;text-align:left;font-size:13px}' +
        'th{background:#f8f9fa;font-weight:600}' +
        '@media print{body{padding:10px}@page{size:A4 landscape;margin:10mm}}</style></head><body>' +
        '<h1>梯众楼梯流水账</h1>' +
        '<h3>导出日期：' + new Date().toISOString().split('T')[0] + '</h3>' +
        '<div class="summary">' +
        '<span>总收入：¥' + totalIncome.toFixed(2) + '</span>' +
        '<span>总支出：¥' + totalExpense.toFixed(2) + '</span>' +
        '<span>总结余：¥' + (totalIncome - totalExpense).toFixed(2) + '</span>' +
        '</div>' +
        '<table><thead><tr><th>日期</th><th>账单户</th><th>类型</th><th>金额</th><th>备注</th><th>来源</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table>' +
        '</body></html>');
    printWindow.document.close();
    // 等待渲染后打印
    setTimeout(function() {
        printWindow.print();
        printWindow.close();
    }, 500);
}

// 导出为图片
// downloadOnly: true 表示直接下载，不尝试复制剪贴板（适合手机端）
function exportAsImage(downloadOnly) {
    closeExportMenu();
    var bills = getFilteredBillsForExport();
    if (bills.length === 0) { showToast('没有可导出的账单', 'error'); return; }

    showToast('正在生成图片...', 'info');

    var filterUser = document.getElementById('homeUserFilter').value;

    // 全年的总收入/总支出/总结余（与该账单户在系统中的账单号对应）
    var currentYear = new Date().getFullYear().toString();
    var yearBills = APP_DATA.bills.filter(function(b) {
        if (b.date < currentYear + '-01-01' || b.date > currentYear + '-12-31') return false;
        if (filterUser !== 'all' && b.userId !== filterUser) return false;
        return true;
    });
    var yearSum = calcTotals(yearBills);
    var yearIncome = yearSum.income, yearExpense = yearSum.expense, yearTotalBalance = yearSum.balance;

    // 当前截取时间段范围内的汇总（用于小字展示）
    var viewSum = calcTotals(bills);
    var totalIncome = viewSum.income, totalExpense = viewSum.expense, balance = viewSum.balance;

    // 构建临时渲染容器
    var container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:-9999px;top:0;width:720px;padding:20px;background:#fff;font-family:"Microsoft YaHei","PingFang SC",sans-serif;color:#333;z-index:9999;';
    
    // 获取当前筛选账单户名称
    var userName = '全部账户';
    var isAll = (filterUser === 'all');
    if (!isAll) {
        var u = APP_DATA.billUsers.find(function(x) { return x.id === filterUser; });
        if (u) userName = u.name;
    }

    // 动态标题
    var pageTitle = isAll ? '梯众楼梯总账' : escapeHtml(userName) + '的账';
    var subInfo = isAll ? '全部账单户' : '账单户：' + escapeHtml(userName);

    // 头部标题
    var html = '<div style="text-align:center;padding-bottom:20px;border-bottom:3px solid #4A90D9;margin-bottom:16px;">';
    html += '<h2 style="margin:0 0 8px;color:#4A90D9;font-size:26px;font-weight:bold;">' + pageTitle + '</h2>';
    // 日期范围：取过滤后账单的最早和最晚日期
    var dateRangeStr = '';
    if (bills.length > 0) {
        var minDate = bills[bills.length - 1].date;
        var maxDate = bills[0].date;
        dateRangeStr = ' | 日期范围：' + minDate + ' ~ ' + maxDate;
    }
    html += '<p style="margin:0;color:#666;font-size:16px;">' + subInfo + dateRangeStr + '</p>';
    html += '</div>';

    // 汇总卡片（全年口径）
    html += '<div style="display:flex;gap:12px;margin-bottom:12px;">';
    html += '<div style="flex:1;padding:14px;border-radius:10px;background:linear-gradient(135deg,#e8f5e9,#f1f8e9);text-align:center;">';
    html += '<div style="font-size:12px;color:#666;margin-bottom:4px;">收入（全年）</div>';
    html += '<div style="font-size:24px;font-weight:bold;color:#00b894;">¥' + yearIncome.toFixed(2) + '</div>';
    html += '</div>';
    html += '<div style="flex:1;padding:14px;border-radius:10px;background:linear-gradient(135deg,#fff3e0,#fce4ec);text-align:center;">';
    html += '<div style="font-size:12px;color:#666;margin-bottom:4px;">支出（全年）</div>';
    html += '<div style="font-size:24px;font-weight:bold;color:#e17055;">¥' + yearExpense.toFixed(2) + '</div>';
    html += '</div>';
    html += '<div style="flex:1;padding:14px;border-radius:10px;background:linear-gradient(135deg,#e3f2fd,#e8eaf6);text-align:center;">';
    html += '<div style="font-size:12px;color:#666;margin-bottom:4px;">总结余（全年）</div>';
    html += '<div style="font-size:24px;font-weight:bold;color:' + (yearTotalBalance >= 0 ? '#00b894' : '#e17055') + ';">¥' + yearTotalBalance.toFixed(2) + '</div>';
    html += '</div>';
    html += '</div>';

    // 小字：截取时间段范围内的总收入/支出/结余
    if (yearTotalBalance !== balance || yearIncome !== totalIncome || yearExpense !== totalExpense) {
        html += '<div style="text-align:center;font-size:12px;color:#888;margin-bottom:12px;white-space:nowrap;">';
        html += '筛选结果：收入 ¥' + totalIncome.toFixed(2) + ' · 支出 ¥' + totalExpense.toFixed(2) + ' · 结余 ¥' + balance.toFixed(2);
        html += '</div>';
    }

    // 账单表格
    html += '<table style="width:100%;border-collapse:collapse;font-size:13px;">';
    html += '<thead><tr style="background:#4A90D9;color:#fff;">';
    html += '<th style="padding:10px 10px;text-align:center;border:1px solid #3a7bc8;font-size:14px;">日期</th>';
    html += '<th style="padding:10px 10px;text-align:center;border:1px solid #3a7bc8;font-size:14px;">类型</th>';
    html += '<th style="padding:10px 10px;text-align:center;border:1px solid #3a7bc8;font-size:14px;">金额</th>';
    html += '<th style="padding:10px 10px;text-align:center;border:1px solid #3a7bc8;font-size:14px;">备注</th>';
    html += '</tr></thead><tbody>';
    
    bills.forEach(function(b, idx) {
        var bg = idx % 2 === 0 ? '#fafafa' : '#fff';
        var typeColor = b.type === '收入' ? '#00b894' : (b.type === '结余' ? '#4A90D9' : '#e17055');
        html += '<tr style="background:' + bg + ';">';
        html += '<td style="padding:6px 10px;border:1px solid #e0e0e0;">' + b.date + '</td>';
        html += '<td style="padding:6px 10px;border:1px solid #e0e0e0;color:' + typeColor + ';font-weight:600;">' + b.type + '</td>';
        html += '<td style="padding:6px 10px;border:1px solid #e0e0e0;text-align:right;color:' + typeColor + ';font-weight:bold;">¥' + (b.amount || 0).toFixed(2) + '</td>';
        html += '<td style="padding:6px 10px;border:1px solid #e0e0e0;">' + escapeHtml(b.note || '-') + '</td>';
        html += '</tr>';
    });
    html += '</tbody></table>';

    // 底部
    html += '<div style="text-align:center;color:#bbb;font-size:11px;margin-top:12px;">共 ' + bills.length + ' 条记录</div>';

    container.innerHTML = html;
    document.body.appendChild(container);

    // 移动端改用纯Canvas绘制（html2canvas在TWA WebView上极易OOM崩溃）
    var isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || window.innerWidth < 768;
    
    if (isMobile) {
        // 纯Canvas 2D绘制，内存安全
        setTimeout(function() {
            exportAsImageCanvas(container, bills, pageTitle, yearIncome, yearExpense, yearTotalBalance, totalIncome, totalExpense, balance, document.body.removeChild.bind(document.body, container), downloadOnly);
        }, 100);
        return;
    }

    // 桌面端仍使用html2canvas
    setTimeout(function() {
        if (typeof html2canvas === 'undefined') {
            document.body.removeChild(container);
            showToast('图片导出功能加载失败，请刷新页面后重试', 'error');
            return;
        }
        html2canvas(container, {
            backgroundColor: '#ffffff',
            scale: 2,
            useCORS: true,
            logging: false
        }).then(function(canvas) {
            document.body.removeChild(container);
            if (downloadOnly) {
                downloadImage(canvas, pageTitle);
                return;
            }
            canvas.toBlob(function(blob) {
                try {
                    navigator.clipboard.write([
                        new ClipboardItem({ 'image/png': blob })
                    ]).then(function() {
                        showToast('图片已复制，可直接粘贴到微信分享', 'success');
                    }).catch(function() {
                        downloadImage(canvas, pageTitle);
                    });
                } catch(e) {
                    downloadImage(canvas, pageTitle);
                }
            }, 'image/png');
        }).catch(function(err) {
            document.body.removeChild(container);
            showToast('图片生成失败：' + err.message, 'error');
        });
    }, 100);
}

// 纯Canvas 2D绘制导出图片（TWA/移动端专用，不依赖html2canvas）
function exportAsImageCanvas(container, bills, pageTitle, yearIncome, yearExpense, yearTotalBalance, totalIncome, totalExpense, balance, cleanup, downloadOnly) {
    var W = 720;
    var PAD = 20;
    var x = PAD, y = PAD;
    var contentW = W - PAD * 2;

    // 预计算高度
    var headerH = 80;   // 标题区域
    var summaryH = 100; // 汇总卡片
    var filterH = 0;    // 筛选行（仅当全年口径与截取时间段口径不同时展示）
    if (yearTotalBalance !== balance || yearIncome !== totalIncome || yearExpense !== totalExpense) {
        filterH = 30;
    }
    var tableHeaderH = 36;
    var rowH = 36;
    var tableH = tableHeaderH + bills.length * rowH;
    var footerH = 40;
    var totalH = headerH + summaryH + filterH + tableH + footerH + PAD * 2;

    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = Math.max(totalH, 100);
    var ctx = canvas.getContext('2d');

    // 白色背景
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, canvas.height);

    y = PAD;

    // ---- 标题 ----
    ctx.fillStyle = '#4A90D9';
    ctx.font = 'bold 26px "Microsoft YaHei","PingFang SC",sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(pageTitle, W / 2, y + 28);
    y += 40;

    // 日期范围
    var dateRangeStr = '';
    if (bills.length > 0) {
        dateRangeStr = '日期范围：' + bills[bills.length - 1].date + ' ~ ' + bills[0].date;
    }
    ctx.fillStyle = '#666';
    ctx.font = '16px "Microsoft YaHei","PingFang SC",sans-serif';
    ctx.fillText(dateRangeStr || ' ', W / 2, y + 20);
    y += 32;

    // 分隔线
    ctx.strokeStyle = '#4A90D9';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(PAD, y);
    ctx.lineTo(W - PAD, y);
    ctx.stroke();
    y += 24;

    // ---- 汇总卡片 ----
    var cardW = Math.floor(contentW / 3) - 8;
    var cardX = [PAD, PAD + cardW + 12, PAD + (cardW + 12) * 2];
    var cardData = [
        { label: '收入（全年）', value: yearIncome, color: '#00b894' },
        { label: '支出（全年）', value: yearExpense, color: '#e17055' },
        { label: '总结余（全年）', value: yearTotalBalance, color: yearTotalBalance >= 0 ? '#00b894' : '#e17055' }
    ];
    var cardTop = y;
    cardData.forEach(function(cd, i) {
        var cx = cardX[i];
        // 卡片背景
        var grd = ctx.createLinearGradient(cx, y, cx, y + 80);
        if (i === 0) { grd.addColorStop(0, '#e8f5e9'); grd.addColorStop(1, '#f1f8e9'); }
        else if (i === 1) { grd.addColorStop(0, '#fff3e0'); grd.addColorStop(1, '#fce4ec'); }
        else { grd.addColorStop(0, '#e3f2fd'); grd.addColorStop(1, '#e8eaf6'); }
        ctx.fillStyle = grd;
        roundRect(ctx, cx, y, cardW, 80, 10);
        ctx.fill();
        // 标签
        ctx.fillStyle = '#666';
        ctx.font = '12px "Microsoft YaHei","PingFang SC",sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(cd.label, cx + cardW / 2, y + 28);
        // 金额
        ctx.fillStyle = cd.color;
        ctx.font = 'bold 24px "Microsoft YaHei","PingFang SC",sans-serif';
        ctx.fillText('¥' + cd.value.toFixed(2), cx + cardW / 2, y + 62);
    });
    y += 92;

    // 筛选行
    if (filterH > 0) {
        ctx.fillStyle = '#888';
        ctx.font = '12px "Microsoft YaHei","PingFang SC",sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('筛选结果：收入 ¥' + totalIncome.toFixed(2) + ' · 支出 ¥' + totalExpense.toFixed(2) + ' · 结余 ¥' + balance.toFixed(2), W / 2, y + 18);
        y += filterH;
    }

    // ---- 表格 ----
    var colX = [PAD, PAD + 120, PAD + 200, PAD + 340, W - PAD];
    var colW = [0, 120, 80, 140, colX[4] - colX[3]];
    var headers = ['日期', '类型', '金额', '备注'];
    var hAligns = ['center', 'center', 'right', 'left'];
    var hColX = [colX[0], colX[1], colX[2], colX[3]];

    // 表头背景
    ctx.fillStyle = '#4A90D9';
    ctx.fillRect(PAD, y, contentW, tableHeaderH);
    // 表头文字
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 14px "Microsoft YaHei","PingFang SC",sans-serif';
    headers.forEach(function(hdr, i) {
        var alignX;
        if (hAligns[i] === 'center') { ctx.textAlign = 'center'; alignX = hColX[i] + colW[i] / 2; }
        else if (hAligns[i] === 'right') { ctx.textAlign = 'right'; alignX = hColX[i] + colW[i] - 8; }
        else { ctx.textAlign = 'left'; alignX = hColX[i] + 8; }
        ctx.fillText(hdr, alignX, y + 25);
    });
    y += tableHeaderH;

    // 表体
    bills.forEach(function(b, idx) {
        var rowY = y + idx * rowH;
        // 斑马纹背景
        ctx.fillStyle = idx % 2 === 0 ? '#fafafa' : '#ffffff';
        ctx.fillRect(PAD, rowY, contentW, rowH);
        // 列边框
        ctx.strokeStyle = '#e0e0e0';
        ctx.lineWidth = 0.5;
        [colX[1], colX[2], colX[3], colX[4]].forEach(function(cx) {
            ctx.beginPath();
            ctx.moveTo(cx, rowY);
            ctx.lineTo(cx, rowY + rowH);
            ctx.stroke();
        });
        // 底部边框
        ctx.beginPath();
        ctx.moveTo(PAD, rowY + rowH);
        ctx.lineTo(colX[4], rowY + rowH);
        ctx.stroke();

        // 日期
        ctx.fillStyle = '#333';
        ctx.font = '13px "Microsoft YaHei","PingFang SC",sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(b.date, colX[0] + colW[1] / 2, rowY + 25);

        // 类型
        var tc = b.type === '收入' ? '#00b894' : (b.type === '结余' ? '#4A90D9' : '#e17055');
        ctx.fillStyle = tc;
        ctx.fillText(b.type, colX[1] + colW[2] / 2, rowY + 25);

        // 金额
        ctx.fillStyle = tc;
        ctx.textAlign = 'right';
        ctx.fillText('¥' + (b.amount || 0).toFixed(2), colX[3] - 8, rowY + 25);

        // 备注（截断超长文本）
        ctx.fillStyle = '#333';
        ctx.textAlign = 'left';
        var note = (b.note || '-').replace(/\n/g, ' ');
        if (note.length > 16) note = note.substring(0, 15) + '…';
        ctx.fillText(note, colX[3] + 8, rowY + 25);
    });
    y += tableH + 16;

    // 底部外框线
    ctx.strokeStyle = '#e0e0e0';
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(PAD, y - 16 - tableH);
    ctx.lineTo(PAD, y - 16);
    ctx.lineTo(colX[4], y - 16);
    ctx.lineTo(colX[4], y - 16 - tableH);
    ctx.stroke();

    // 页脚
    ctx.fillStyle = '#bbb';
    ctx.font = '11px "Microsoft YaHei","PingFang SC",sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('共 ' + bills.length + ' 条记录', W / 2, y + 14);

    // 清理DOM容器
    cleanup();

    // 下载
    canvas.toBlob(function(blob) {
        if (!blob) { showToast('图片生成失败', 'error'); return; }
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.download = (pageTitle || '账单') + '_' + new Date().toISOString().split('T')[0] + '.png';
        link.href = url;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(function() { URL.revokeObjectURL(url); }, 2000);
        showToast('图片已下载', 'success');
    }, 'image/png', 0.92);
}

// 辅助：圆角矩形
function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

// 下载图片（使用 toBlob 避免 toDataURL 的 base64 大字符串导致 WebView OOM 崩溃）
// 在TWA/WebView环境中，优先用 navigator.share 分享；不可用时弹出大图预览让用户长按保存，避免 <a download> 闪退
function downloadImage(canvas, pageTitle) {
    var fileName = (pageTitle || '账单') + '_' + new Date().toISOString().split('T')[0] + '.png';

    // 判断是否在 TWA/WebView 环境（无普通下载能力）
    var isTwa = /android|webview/i.test(navigator.userAgent) || window.twa || (window.cordova);

    canvas.toBlob(function(blob) {
        if (!blob) { showToast('图片生成失败', 'error'); return; }
        var url = URL.createObjectURL(blob);

        // 方案1：Web Share API（可保存相册/分享），在 TWA/WebView 上最可靠
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [new File([blob], fileName, { type: 'image/png' })] })) {
            var file = new File([blob], fileName, { type: 'image/png' });
            navigator.share({ files: [file], title: pageTitle || '账单' }).then(function() {
                showToast('已分享/保存图片', 'success');
            }).catch(function(e) {
                // 用户取消或分享失败，回退到预览（TWA）或下载（普通浏览器）
                console.log('分享取消，回退处理:', e.message);
                fallbackDownload(url, fileName, isTwa);
            });
        }
        // 方案2：普通 <a download> 下载（非WebView环境），或 TWA 中弹出预览
        else {
            fallbackDownload(url, fileName, isTwa);
        }

        setTimeout(function() { URL.revokeObjectURL(url); }, 2000);
    }, 'image/png', 0.92);
}

// 普通下载回退：TWA环境弹出大图预览让用户长按保存，普通浏览器用 <a download>
function fallbackDownload(url, fileName, isTwa) {
    if (isTwa) {
        // TWA/WebView：弹出全屏图片预览，用户长按可保存到相册，避免 <a download> 闪退
        showTwaImagePreview(url, fileName);
        return;
    }
    // 普通浏览器：正常 <a download>
    var link = document.createElement('a');
    link.download = fileName;
    link.href = url;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('图片已下载', 'success');
}

// 弹出全屏图片预览（TWA 环境用，让用户长按保存到相册）
function showTwaImagePreview(url, fileName) {
    // 创建遮罩层
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.92);z-index:999999;display:flex;flex-direction:column;align-items:center;justify-content:center;';
    // 关闭按钮
    var closeBtn = document.createElement('button');
    closeBtn.textContent = '✕ 关闭';
    closeBtn.style.cssText = 'position:absolute;top:16px;right:16px;padding:8px 16px;background:rgba(255,255,255,0.2);color:#fff;border:none;border-radius:8px;font-size:14px;cursor:pointer;';
    closeBtn.onclick = function() { document.body.removeChild(overlay); };
    // 提示文字
    var tip = document.createElement('p');
    tip.textContent = '长按下方图片，选择「保存图片」即可保存到相册';
    tip.style.cssText = 'color:#fff;font-size:13px;margin:0 0 12px 0;text-align:center;padding:0 20px;';
    // 图片
    var img = document.createElement('img');
    img.src = url;
    img.style.cssText = 'max-width:92%;max-height:78%;object-fit:contain;border-radius:6px;box-shadow:0 4px 20px rgba(0,0,0,0.5);background:#fff;';
    img.onerror = function() {
        closeBtn.textContent = '✕ 关闭';
    };
    overlay.appendChild(closeBtn);
    overlay.appendChild(tip);
    overlay.appendChild(img);
    document.body.appendChild(overlay);
    showToast('长按图片保存到相册', 'info');
}

// 导出当前筛选账单（详情弹窗用）
function exportCurrentBills(format) {
    if (format === 'xlsx') exportAsXLSX();
    else exportAsPDF();
}

// ==================== 批量操作 ====================
var batchMode = null; // 'edit' | 'delete' | null
var selectedBillIds = [];

function toggleBatchEdit() {
    if (batchMode === 'edit') { cancelBatchAction(); return; }
    batchMode = 'edit';
    enterBatchMode();
}

function toggleBatchDelete() {
    if (batchMode === 'delete') { cancelBatchAction(); return; }
    batchMode = 'delete';
    enterBatchMode();
}

function enterBatchMode() {
    selectedBillIds = [];
    document.getElementById('colCheckTh').style.display = '';
    document.querySelectorAll('.col-check').forEach(function(td) { td.style.display = ''; });
    document.getElementById('batchConfirmBtn').style.display = '';
    document.getElementById('batchCancelBtn').style.display = '';
    document.getElementById('batchCount').style.display = '';
    document.getElementById('selectAllCheckbox').checked = false;
    // 显示 colgroup 中 check 列
    var checkCol = document.querySelector('colgroup.col-resize-group col[data-col="check"]');
    if (checkCol) checkCol.style.display = '';
    updateBatchCount();
}

function cancelBatchAction() {
    batchMode = null;
    selectedBillIds = [];
    document.getElementById('colCheckTh').style.display = 'none';
    document.querySelectorAll('.col-check').forEach(function(td) { td.style.display = 'none'; });
    document.getElementById('batchConfirmBtn').style.display = 'none';
    document.getElementById('batchCancelBtn').style.display = 'none';
    document.getElementById('batchCount').style.display = 'none';
    document.getElementById('selectAllCheckbox').checked = false;
    // 隐藏 colgroup 中 check 列
    var checkCol = document.querySelector('colgroup.col-resize-group col[data-col="check"]');
    if (checkCol) checkCol.style.display = 'none';
}

function toggleSelectAll(cb) {
    var checks = document.querySelectorAll('.bill-checkbox');
    selectedBillIds = [];
    checks.forEach(function(c) {
        c.checked = cb.checked;
        if (cb.checked) selectedBillIds.push(c.dataset.id);
    });
    updateBatchCount();
}

function updateBatchCount() {
    document.getElementById('batchCount').textContent = '已选 ' + selectedBillIds.length + ' 条';
}

// 监听复选框变化
document.addEventListener('change', function(e) {
    if (e.target.classList.contains('bill-checkbox')) {
        var id = e.target.dataset.id;
        if (e.target.checked) {
            if (selectedBillIds.indexOf(id) === -1) selectedBillIds.push(id);
        } else {
            selectedBillIds = selectedBillIds.filter(function(x) { return x !== id; });
        }
        updateBatchCount();
    }
});

function confirmBatchAction() {
    // 重新从复选框收集选中ID
    selectedBillIds = [];
    document.querySelectorAll('.bill-checkbox:checked').forEach(function(c) {
        selectedBillIds.push(c.dataset.id);
    });

    if (selectedBillIds.length === 0) {
        showToast('请先勾选账单', 'error');
        return;
    }

    if (batchMode === 'delete') {
        if (!confirm('确定要删除选中的 ' + selectedBillIds.length + ' 条账单吗？此操作不可恢复。')) return;
        // 记录所有删除ID
        var now = new Date().toISOString();
        selectedBillIds.forEach(function(id) { _deletedBills[id] = now; });
        _saveDeletedBills();
        APP_DATA.bills = APP_DATA.bills.filter(function(b) { return selectedBillIds.indexOf(b.id) === -1; });
        saveData();
        syncPushForce();
        cancelBatchAction();
        renderHomeView();
        showToast('已删除 ' + selectedBillIds.length + ' 条账单', 'success');
    } else if (batchMode === 'edit') {
        openBatchEditModal();
    }
}

// ==================== 批量修改弹窗 ====================
function openBatchEditModal() {
    document.getElementById('batchEditDateCheck').checked = false;
    document.getElementById('batchEditTypeCheck').checked = false;
    document.getElementById('batchEditAmountCheck').checked = false;
    document.getElementById('batchEditNoteCheck').checked = false;
    document.getElementById('batchEditSourceCheck').checked = false;
    document.getElementById('batchEditUserCheck').checked = false;
    document.getElementById('batchEditDate').disabled = true;
    document.getElementById('batchEditType').disabled = true;
    document.getElementById('batchEditAmount').disabled = true;
    document.getElementById('batchEditNote').disabled = true;
    document.getElementById('batchEditSource').disabled = true;
    document.getElementById('batchEditUser').disabled = true;
    
    // 填充账单户下拉
    var userSel = document.getElementById('batchEditUser');
    userSel.innerHTML = '<option value="">-- 请选择 --</option>';
    APP_DATA.billUsers.forEach(function(u) {
        var opt = document.createElement('option');
        opt.value = u.id;
        opt.textContent = u.name;
        userSel.appendChild(opt);
    });
    
    openModal('batchEditModal');
}

function closeBatchEditModal() {
    closeModal('batchEditModal');
}

// 批量编辑字段的checkbox联动
['batchEditDateCheck','batchEditTypeCheck','batchEditAmountCheck','batchEditNoteCheck','batchEditSourceCheck'].forEach(function(checkId) {
    var checkEl = document.getElementById(checkId);
    if (checkEl) {
        checkEl.addEventListener('change', function() {
            var inputId = checkId.replace('Check', '');
            var inputEl = document.getElementById(inputId);
            if (inputEl) inputEl.disabled = !this.checked;
        });
    }
});

function saveBatchEdit() {
    if (selectedBillIds.length === 0) {
        showToast('没有选中的账单', 'error');
        return;
    }

    var updates = {};
    if (document.getElementById('batchEditDateCheck').checked) updates.date = document.getElementById('batchEditDate').value;
    if (document.getElementById('batchEditTypeCheck').checked) updates.type = document.getElementById('batchEditType').value;
    if (document.getElementById('batchEditAmountCheck').checked) {
        var batchAmount = parseFloat(document.getElementById('batchEditAmount').value);
        if (isNaN(batchAmount) || batchAmount === 0) { showToast('请输入有效金额', 'error'); return; }
        updates.amount = batchAmount;
    }
    if (document.getElementById('batchEditNoteCheck').checked) updates.note = document.getElementById('batchEditNote').value;
    if (document.getElementById('batchEditSourceCheck').checked) updates.source = document.getElementById('batchEditSource').value;
    if (document.getElementById('batchEditUserCheck').checked) updates.userId = document.getElementById('batchEditUser').value;

    if (Object.keys(updates).length === 0) {
        showToast('请至少勾选一个要修改的字段', 'error');
        return;
    }

    // 账单户修改校验
    if (updates.userId && !updates.userId.trim()) {
        showToast('请选择有效的账单户', 'error');
        return;
    }

    var changedFields = Object.keys(updates);
    APP_DATA.bills.forEach(function(b) {
        if (selectedBillIds.indexOf(b.id) !== -1) {
            changedFields.forEach(function(key) { b[key] = updates[key]; });
            markBillFieldsChanged(b, changedFields);
        }
    });

    saveData();
    closeBatchEditModal();
    cancelBatchAction();
    renderHomeView();
    showToast('已批量修改 ' + selectedBillIds.length + ' 条账单', 'success');
}

// ==================== 手动录入 ====================
function openManualEntry() {
    var sel = document.getElementById('manualUser');
    sel.innerHTML = '<option value="">-- 请选择账单户 --</option>';
    APP_DATA.billUsers.forEach(function(u) {
        sel.innerHTML += '<option value="' + u.id + '">' + u.name + '</option>';
    });
    // 如果在导入页面中打开手动录入，自动匹配导入账单的账单户
    if (window._previewUserId) {
        sel.value = window._previewUserId;
    }
    document.getElementById('manualDate').value = new Date().toISOString().split('T')[0];
    document.getElementById('manualAmount').value = '';
    document.getElementById('manualNote').value = '';
    document.getElementById('manualType').value = '支出';
    openModal('manualEntryModal');
}

function openManualEntryFromHome() {
    openManualEntry();
}

function closeManualEntry() {
    closeModal('manualEntryModal');
}

function addManualEntry() {
    var userId = document.getElementById('manualUser').value;
    if (!userId) { showToast('请选择账单户', 'error'); return; }

    var date = document.getElementById('manualDate').value;
    var type = document.getElementById('manualType').value;
    var amount = parseFloat(document.getElementById('manualAmount').value);
    var note = document.getElementById('manualNote').value;

    if (!date) { showToast('请选择日期', 'error'); return; }
    if (!amount || amount === 0 || isNaN(amount)) { showToast('请输入有效金额', 'error'); return; }
    if (type !== '结余' && amount < 0) { showToast('支出/收入金额不能为负数', 'error'); return; }

    var bill = {
        id: generateId('bill'),
        userId: userId,
        date: date,
        type: type,
        amount: amount,
        note: note,
        source: '手动录入',
        createdAt: Date.now(),
        updatedAt: new Date().toISOString()
    };
    initBillFieldTimestamps(bill);

    // 如果导入弹窗是打开状态，添加到预览列表而非直接入库
    var importModal = document.getElementById('importModal');
    if (importModal && importModal.classList.contains('active')) {
        // 确保选择了同一个账单户（或使用预览已有的账单户）
        var previewUserId = window._previewUserId;
        if (!previewUserId) {
            // 首次手动录入，设置预览账单户
            previewUserId = userId;
            window._previewUserId = userId;
        }
        // 使用预览账单户（保证一致性）
        bill.userId = previewUserId;
        if (!window._previewBills) window._previewBills = [];
        window._previewBills.push(bill);
        showPreview(window._previewBills, window._previewUserId);
        closeManualEntry();
        showToast('已添加到预览列表，请检查后点击"确认导入"', 'success');
        return;
    }

    // 非导入页面：直接入库
    APP_DATA.bills.push(bill);
    saveData();
    closeManualEntry();
    renderHomeView();
    showToast('账单添加成功', 'success');
}

// ==================== 设置页 ====================
function renderSettingsView() {
    renderAccountGrid();
    renderBillUserGrid();
    // 最近一次导入的补救条已迁到「数据备份」下方，切换视图时刷新
    renderLastImportBar();
}

// ==================== 数据备份 ====================
function exportAllData() {
    var backup = {
        version: 1,
        exportedAt: new Date().toISOString(),
        accounts: APP_DATA.accounts,
        billUsers: APP_DATA.billUsers,
        bills: APP_DATA.bills
    };
    var blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var fileName = '记账数据备份_' + new Date().toISOString().slice(0, 10) + '.json';
    // TWA/WebView环境优先用分享
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [new File([blob], fileName, { type: 'application/json' })] })) {
        navigator.share({ files: [new File([blob], fileName, { type: 'application/json' })], title: '记账数据备份' }).catch(function() {
            // 用户取消，回退下载
            downloadBlobFallback(url, fileName);
        });
        setTimeout(function() { URL.revokeObjectURL(url); }, 2000);
        showToast('已分享/保存数据', 'success');
    } else {
        downloadBlobFallback(url, fileName);
    }
}

// 数据文件下载回退
function downloadBlobFallback(url, fileName) {
    var isTwa = /android|webview/i.test(navigator.userAgent) || window.twa || (window.cordova);
    if (isTwa) {
        // TWA环境：直接提示，避免 <a download> 闪退（JSON无法长按保存，提示用户用浏览器导出）
        showToast('APP内不支持导出JSON文件，请在浏览器版中操作', 'error');
        URL.revokeObjectURL(url);
        return;
    }
    var a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('数据已导出', 'success');
}

function importAllData(input) {
    var file = input.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(e) {
        try {
            var backup = JSON.parse(e.target.result);
            if (!backup.accounts || !backup.bills) {
                showToast('备份文件格式不正确', 'error');
                return;
            }
            if (!confirm('确认导入备份数据？' +
                '\n账号数：' + backup.accounts.length +
                '\n账单数：' + backup.bills.length +
                '\n\n导入后将覆盖当前所有数据，此操作不可撤销！')) return;
            
            APP_DATA.accounts = backup.accounts;
            APP_DATA.billUsers = backup.billUsers || [];
            APP_DATA.bills = backup.bills;
            APP_DATA.currentAccountId = null;
            _CACHE.cred = null;
            _LAST_SYNC_HASH = '';
            
            // 先存到本地
            _IDB.setItem('billApp_data', {
                accounts: APP_DATA.accounts,
                billUsers: APP_DATA.billUsers,
                bills: APP_DATA.bills
            }).then(function() {
                return _IDB.removeItem('billApp_savedCred');
            }).then(function() {
                return _IDB.removeItem('billApp_lastAccount');
            }).then(function() {
                // 强制同步到云端，等完成后才刷新
                showToast('正在同步到云端...', 'info');
                return forceSyncPush();
            }).then(function() {
                showToast('数据已导入并同步到云端，即将刷新', 'success');
                setTimeout(function() { location.reload(); }, 2000);
            }).catch(function(err) {
                console.error('导入同步失败:', err);
                showToast('本地已保存，但云端同步失败，刷新后重试', 'error');
                setTimeout(function() { location.reload(); }, 3000);
            });
        } catch(err) {
            showToast('文件解析失败，请检查文件格式', 'error');
        }
    };
    reader.readAsText(file);
    input.value = '';
}

// 账号户管理
function renderAccountGrid() {
    dedupAccounts();  // 打开管理页时即时去重
    var grid = document.getElementById('accountGrid');
    var empty = document.getElementById('accountEmpty');
    if (APP_DATA.accounts.length === 0) {
        grid.innerHTML = '';
        empty.style.display = 'block';
    } else {
        empty.style.display = 'none';
        var html = '';
        APP_DATA.accounts.forEach(function(acc) {
            html += '<div class="user-card account-card">' +
                '<div class="user-avatar" style="background:' + (acc.role === 'admin' ? '#E17055' : '#4A90D9') + ';">' +
                    acc.name.charAt(0).toUpperCase() +
                '</div>' +
                '<div class="user-name">' + acc.name + '</div>' +
                '<div class="account-meta">' +
                    '<span class="account-badge ' + (acc.role === 'admin' ? 'admin' : '') + '">' +
                        (acc.role === 'admin' ? '管理员' : '普通用户') +
                    '</span>' +
                '</div>' +
                '<div class="card-actions">' +
                    '<button onclick="openEditAccountPasswordModal(\'' + acc.id + '\')">🔑 改密码</button>' +
                    (acc.role !== 'admin' ? '<button onclick="deleteAccount(\'' + acc.id + '\')" style="border-color:var(--danger);color:var(--danger);">删除</button>' : '') +
                '</div>' +
                '</div>';
        });
        grid.innerHTML = html;
    }
}

function openAddAccountModal() {
    document.getElementById('newAccountName').value = '';
    document.getElementById('newAccountPassword').value = '';
    document.getElementById('newAccountPassword2').value = '';
    openModal('addAccountModal');
}

function closeAddAccountModal() {
    closeModal('addAccountModal');
}

function addAccount() {
    var name = document.getElementById('newAccountName').value.trim();
    var pw1 = document.getElementById('newAccountPassword').value;
    var pw2 = document.getElementById('newAccountPassword2').value;

    if (!name) { showToast('请输入账号名', 'error'); return; }
    if (!pw1) { showToast('请设置密码', 'error'); return; }
    if (pw1 !== pw2) { showToast('两次密码不一致', 'error'); return; }
    if (APP_DATA.accounts.some(function(a) { return a.name === name; })) {
        showToast('账号名已存在', 'error'); return;
    }

    APP_DATA.accounts.push({
        id: generateId('account'),
        name: name,
        password: pw1,
        role: 'user',
        createdAt: new Date().toISOString()
    });
    saveData();
    closeAddAccountModal();
    renderAccountGrid();
    initLogin();
    showToast('账号添加成功', 'success');
}

function openEditAccountPasswordModal(accountId) {
    var acc = APP_DATA.accounts.find(function(a) { return a.id === accountId; });
    if (!acc) return;
    document.getElementById('editAccountNameDisplay').textContent = acc.name;
    document.getElementById('editAccountNewPassword').value = '';
    document.getElementById('editAccountNewPassword2').value = '';
    document.getElementById('editAccountPasswordModal')._accountId = accountId;
    openModal('editAccountPasswordModal');
}

function closeEditAccountPasswordModal() {
    closeModal('editAccountPasswordModal');
}

function saveAccountPassword() {
    var accountId = document.getElementById('editAccountPasswordModal')._accountId;
    var acc = APP_DATA.accounts.find(function(a) { return a.id === accountId; });
    if (!acc) return;

    var pw1 = document.getElementById('editAccountNewPassword').value;
    var pw2 = document.getElementById('editAccountNewPassword2').value;
    if (!pw1) { showToast('请输入新密码', 'error'); return; }
    if (pw1 !== pw2) { showToast('两次密码不一致', 'error'); return; }

    acc.password = pw1;
    saveData();
    closeEditAccountPasswordModal();
    showToast('密码已修改', 'success');
}

// 去重：同名账号只保留第一个，清理同步产生的重复
function dedupAccounts() {
    var before = APP_DATA.accounts.length;
    var seen = {};
    var unique = [];
    APP_DATA.accounts.forEach(function(acc) {
        if (!seen[acc.name]) {
            seen[acc.name] = true;
            unique.push(acc);
        }
    });
    if (unique.length < before) {
        APP_DATA.accounts = unique;
        saveData();
        console.log('[数据] ✅ 账号去重: ' + before + '→' + unique.length + ' (清理了' + (before - unique.length) + '个重复)');
    }
    return unique.length;
}

// 去重：同名账单户保留最早创建的，清理多设备同步产生的重复
function dedupBillUsers() {
    var before = APP_DATA.billUsers.length;
    var nameMap = {}; // name → {keep: 最早的用户, removeIds: [被删除的ID列表]}
    
    APP_DATA.billUsers.forEach(function(u) {
        if (!nameMap[u.name]) {
            nameMap[u.name] = { keep: u, removeIds: [] };
        } else {
            var exist = nameMap[u.name];
            // 保留创建更早的那个
            if ((u.createdAt || '') < (exist.keep.createdAt || '')) {
                exist.removeIds.push(exist.keep.id);
                exist.keep = u;
            } else {
                exist.removeIds.push(u.id);
            }
        }
    });
    
    var removeIds = [];
    Object.values(nameMap).forEach(function(item) {
        removeIds = removeIds.concat(item.removeIds);
    });
    
    if (removeIds.length > 0) {
        // 把被删用户名下的账单迁到保留用户名下
        Object.values(nameMap).forEach(function(item) {
            if (item.removeIds.length > 0) {
                item.removeIds.forEach(function(rid) {
                    APP_DATA.bills.forEach(function(b) {
                        if (b.userId === rid) b.userId = item.keep.id;
                    });
                });
            }
        });
        
        // 过滤掉重复用户
        var removeSet = {};
        removeIds.forEach(function(id) { removeSet[id] = true; });
        APP_DATA.billUsers = APP_DATA.billUsers.filter(function(u) { return !removeSet[u.id]; });
        
        saveData();
        console.log('[数据] ✅ 账单户去重: ' + before + '→' + APP_DATA.billUsers.length + ' (清理了' + (before - APP_DATA.billUsers.length) + '个重复, 账单已迁移)');
    }
    return APP_DATA.billUsers.length;
}

function deleteAccount(accountId) {
    var acc = APP_DATA.accounts.find(function(a) { return a.id === accountId; });
    if (!acc) return;
    if (acc.role === 'admin') { showToast('不能删除管理员账号', 'error'); return; }
    if (!confirm('确定要删除账号"' + acc.name + '"吗？')) return;
    APP_DATA.accounts = APP_DATA.accounts.filter(function(a) { return a.id !== accountId; });
    saveData();
    renderAccountGrid();
    initLogin();
    showToast('账号已删除', 'success');
}

// 账单户管理
function renderBillUserGrid() {
    dedupBillUsers();  // 打开管理页时即时去重
    var grid = document.getElementById('billUserGrid');
    var empty = document.getElementById('billUserEmpty');
    if (APP_DATA.billUsers.length === 0) {
        grid.innerHTML = '';
        empty.style.display = 'block';
    } else {
        empty.style.display = 'none';
        var html = '';
        APP_DATA.billUsers.forEach(function(u) {
            // 统计该账单户的数据
            var uSum = calcTotals(APP_DATA.bills.filter(function(b) { return b.userId === u.id; }));
            var income = uSum.income, expense = uSum.expense;
            html += '<div class="user-card">' +
                '<div class="user-avatar" style="background:' + u.color + ';">' + u.name.charAt(0) + '</div>' +
                '<div class="user-name">' + u.name + '</div>' +
                '<div class="user-stats">' +
                    '<span>收入<div class="stat-value income">¥' + formatMoney(income) + '</div></span>' +
                    '<span>支出<div class="stat-value expense">¥' + formatMoney(expense) + '</div></span>' +
                '</div>' +
                '<div class="card-actions">' +
                    '<button onclick="openEditUserModal(\'' + u.id + '\')">✏️ 编辑</button>' +
                    '<button onclick="deleteUser(\'' + u.id + '\')" style="border-color:var(--danger);color:var(--danger);">删除</button>' +
                '</div>' +
                '</div>';
        });
        grid.innerHTML = html;
    }
}

function openAddUserModal() {
    document.getElementById('newUserName').value = '';
    document.querySelectorAll('#colorPicker .color-dot').forEach(function(d) { d.classList.remove('active'); });
    document.querySelector('#colorPicker .color-dot').classList.add('active');
    openModal('addUserModal');
}

function closeAddUserModal() {
    closeModal('addUserModal');
}

// 颜色选择器交互
document.addEventListener('click', function(e) {
    if (e.target.classList.contains('color-dot')) {
        var picker = e.target.parentElement;
        picker.querySelectorAll('.color-dot').forEach(function(d) { d.classList.remove('active'); });
        e.target.classList.add('active');
    }
    closeExportMenu(e);
});

function addUser() {
    var name = document.getElementById('newUserName').value.trim();
    if (!name) { showToast('请输入账单户名称', 'error'); return; }
    if (APP_DATA.billUsers.some(function(u) { return u.name === name; })) {
        showToast('账单户名称已存在', 'error'); return;
    }
    var activeDot = document.querySelector('#colorPicker .color-dot.active');
    var color = activeDot ? activeDot.dataset.color : '#4A90D9';

    APP_DATA.billUsers.push({
        id: generateId('user'),
        name: name,
        color: color,
        createdAt: new Date().toISOString()
    });
    saveData();
    closeAddUserModal();
    renderBillUserGrid();
    renderHomeView();
    showToast('账单户添加成功', 'success');
}

function openEditUserModal(userId) {
    var u = APP_DATA.billUsers.find(function(x) { return x.id === userId; });
    if (!u) return;
    document.getElementById('editUserName').value = u.name;
    document.querySelectorAll('#editColorPicker .color-dot').forEach(function(d) {
        d.classList.remove('active');
        if (d.dataset.color === u.color) d.classList.add('active');
    });
    document.getElementById('editUserModal')._userId = userId;
    openModal('editUserModal');
}

function closeEditUserModal() {
    closeModal('editUserModal');
}

function saveEditUser() {
    var userId = document.getElementById('editUserModal')._userId;
    var u = APP_DATA.billUsers.find(function(x) { return x.id === userId; });
    if (!u) return;

    var name = document.getElementById('editUserName').value.trim();
    if (!name) { showToast('请输入账单户名称', 'error'); return; }
    var conflict = APP_DATA.billUsers.some(function(x) { return x.name === name && x.id !== userId; });
    if (conflict) { showToast('账单户名称已存在', 'error'); return; }

    u.name = name;
    var activeDot = document.querySelector('#editColorPicker .color-dot.active');
    if (activeDot) u.color = activeDot.dataset.color;
    saveData();
    closeEditUserModal();
    renderBillUserGrid();
    renderHomeView();
    showToast('账单户已更新', 'success');
}

function deleteUser(userId) {
    var u = APP_DATA.billUsers.find(function(x) { return x.id === userId; });
    if (!u) return;
    var billCount = APP_DATA.bills.filter(function(b) { return b.userId === userId; }).length;
    if (!confirm('确定要删除账单户"' + u.name + '"吗？\n' + (billCount > 0 ? '（该账单户下有 ' + billCount + ' 条账单记录将被一并删除）' : ''))) return;
    APP_DATA.bills = APP_DATA.bills.filter(function(b) { return b.userId !== userId; });
    APP_DATA.billUsers = APP_DATA.billUsers.filter(function(x) { return x.id !== userId; });
    saveData();
    renderBillUserGrid();
    renderHomeView();
    showToast('账单户已删除', 'success');
}

// ==================== 导入弹窗 ====================
function openImportModal() {
    // 填充账单户下拉
    var sel = document.getElementById('importUser');
    sel.innerHTML = '<option value="">-- 请选择账单户 --</option>';
    APP_DATA.billUsers.forEach(function(u) {
        var opt = document.createElement('option');
        opt.value = u.id;
        opt.textContent = u.name;
        sel.appendChild(opt);
    });
    document.getElementById('billFileInput').value = '';
    document.getElementById('cameraInput').value = '';
    document.getElementById('selectedFileName').textContent = '';
    document.getElementById('imagePreview').style.display = 'none';
    _boxes = [];
    window._currentOCRFile = null;
    document.getElementById('imagePreview').style.display = 'none';
    _boxes = [];
    window._currentOCRFile = null;
    if (typeof setOCRMode === 'function') setOCRMode('auto');
    clearPasteContent();
    // 清除上一次识别出的预览记录（表格、区域、计数）
    window._previewBills = [];
    window._dupResults = [];
    window._ocrLastText = '';
    window._ocrCorrectionInfo = null;
    var previewArea = document.getElementById('previewArea');
    if (previewArea) { previewArea.style.display = 'none'; }
    var tbody = document.getElementById('previewTbody');
    if (tbody) { tbody.innerHTML = ''; }
    var countEl = document.getElementById('previewCount');
    if (countEl) { countEl.textContent = '0'; }
    var dupBar = document.getElementById('dupWarningBar');
    if (dupBar) { dupBar.style.display = 'none'; }
    // 重置OCR引擎徽章为默认值，避免显示旧的失败状态
    window._ocrActualEngine = null;
    if (typeof updateOCREngineBadge === 'function') updateOCREngineBadge();
    // 加载框选模板
    if (typeof loadBoxTemplates === 'function') loadBoxTemplates();
    // 恢复上次的「未识别成功」清单（关掉弹窗再打开仍能看到）
    if (typeof renderBatchFailPanel === 'function') renderBatchFailPanel();
    openModal('importModal');
}

function closeImportModal() {
    closeModal('importModal');
    window._previewBills = [];
    _stopImportUserBlink();
}

// 未选择账单户时：下拉框持续闪烁（一直闪到选好为止）+ 滚动定位 + 轻提示
function _blinkImportUser() {
    var sel = document.getElementById('importUser');
    if (!sel) return;
    if (sel.value) { _stopImportUserBlink(); return; } // 已经选了，不再闪
    if (!sel.classList.contains('blink-warn')) {
        sel.classList.add('blink-warn');
        try { sel.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { try { sel.scrollIntoView(); } catch (e2) {} }
        try { sel.focus({ preventScroll: true }); } catch (e) {}
    }
    // 提示只弹一次，避免反复解析时刷屏
    if (!window._importUserBlinkToasted) {
        window._importUserBlinkToasted = true;
        showToast('请先选择账单户，否则无法导入', 'error');
    }
    // 兜底轮询：即使某些浏览器动画被中断，也保证状态跟随选择结果
    if (window._importUserBlinkTimer) clearInterval(window._importUserBlinkTimer);
    window._importUserBlinkTimer = setInterval(function() {
        var s = document.getElementById('importUser');
        if (!s || !s.classList.contains('blink-warn')) { clearInterval(window._importUserBlinkTimer); window._importUserBlinkTimer = null; return; }
        if (s.value) _stopImportUserBlink();
    }, 400);
}

// 停止闪烁（用户已选账单户 / 关闭弹窗）
function _stopImportUserBlink() {
    var sel = document.getElementById('importUser');
    if (sel) sel.classList.remove('blink-warn');
    if (window._importUserBlinkTimer) {
        clearInterval(window._importUserBlinkTimer);
        window._importUserBlinkTimer = null;
    }
    window._importUserBlinkToasted = false;
}

// 用户补选账单户后，同步预览数据并重新检测重复
function onImportUserChange() {
    var v = document.getElementById('importUser').value;
    if (!v) return;
    _stopImportUserBlink();
    window._previewUserId = v;
    if (window._previewBills && window._previewBills.length) {
        showPreview(window._previewBills, v);
        showToast('已选择账单户，可以点「确认导入」了', 'success');
    } else {
        // 还没识别出账单，先把「确认导入」解禁（识别完会再按账单户状态刷新）
        var cbtn = document.getElementById('confirmImportBtn');
        if (cbtn) cbtn.disabled = false;
    }
}

// ==================== 文件拖拽 ====================
(function() {
    var dropZone = document.getElementById('fileDropZone');
    if (!dropZone) return;
    dropZone.addEventListener('dragover', function(e) { e.preventDefault(); dropZone.classList.add('dragover'); });
    dropZone.addEventListener('dragleave', function() { dropZone.classList.remove('dragover'); });
    dropZone.addEventListener('drop', function(e) {
        e.preventDefault();
        dropZone.classList.remove('dragover');
        var files = e.dataTransfer.files;
        if (!files || files.length === 0) return;
        if (files.length > 1 || window._ocrBatchActive) {
            enableBatchMode();
            addFilesToBatch(files);
        } else {
            processFile(files[0]);
        }
    });
    dropZone.addEventListener('click', function(e) {
        // 点在按钮/开关/输入框（含它们内部的 span 子元素）上时，不要触发选择文件
        var t = e.target;
        if (t && t.closest && t.closest('button, input, label, select, a, .batch-mode-toggle, .file-type-tags')) return;
        if (t && (t.tagName === 'BUTTON' || t.tagName === 'INPUT' || t.tagName === 'LABEL')) return;
        document.getElementById('billFileInput').click();
    });
})();

function handleFileSelect(input) {
    var files = (input && input.files) ? input.files : null;
    if (!files || files.length === 0) return;
    if (files.length > 1 || window._ocrBatchActive) {
        addFilesToBatch(files);
    } else {
        processFile(files[0]);
    }
    input.value = ''; // 允许再次选择同一个文件
}

function processFile(file) {
    var ext = file.name.split('.').pop().toLowerCase();
    document.getElementById('selectedFileName').textContent = '已选择：' + file.name;

    if (ext === 'csv' || ext === 'txt') {
        var reader = new FileReader();
        reader.onload = function(e) {
            parseTextContent(e.target.result, file.name);
        };
        reader.readAsText(file, 'UTF-8');
    } else if (ext === 'xlsx' || ext === 'xls') {
        var userId = document.getElementById('importUser').value;
        if (!userId) { _blinkImportUser(); }
        var reader = new FileReader();
        reader.onload = function(e) {
            try {
                var wb = XLSX.read(e.target.result, { type: 'array' });
                var sheet = wb.Sheets[wb.SheetNames[0]];
                if (!sheet) { showToast('Excel中没有可用工作表', 'error'); return; }
                // 用二维数组方式读取，保留列结构
                var rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
                if (!Array.isArray(rows)) {
                    // 兼容：如果 sheet_to_json 返回异常，回退到 CSV 解析
                    var csvText = XLSX.utils.sheet_to_csv(sheet);
                    parseTextContent(csvText, file.name);
                    return;
                }
                parseExcelRows(rows, file.name, userId);
            } catch (err) {
                console.error('Excel解析错误', err);
                showToast('Excel解析失败：' + err.message, 'error');
            }
        };
        reader.readAsArrayBuffer(file);
    } else if (ext === 'png' || ext === 'jpg' || ext === 'jpeg') {
        processImageOCR(file);
    } else {
        showToast('不支持的文件格式', 'error');
    }
}

// ==================== 多图批量识别 ====================
var BATCH_MODE_KEY = 'billBatchModeOn';

// 兼容旧入口（拖拽多文件等）：直接打开开关
function enableBatchMode() { toggleBatchMode(true); }

// 开关主逻辑：force=true 强制开，false 强制关，不传则切换
function toggleBatchMode(force) {
    var on = (typeof force === 'boolean') ? force : !window._ocrBatchActive;
    window._ocrBatchActive = on;
    if (on && !window._ocrBatchQueue) window._ocrBatchQueue = [];
    try { localStorage.setItem(BATCH_MODE_KEY, on ? '1' : '0'); } catch (e) {}
    syncBatchSwitch(on);
    renderBatchStrip();
    if (on) {
        showToast('多图识别已开启：可一次选择/拍摄多张截图，识别完逐张核对', 'success');
    } else if ((window._ocrBatchQueue || []).length) {
        showToast('多图识别已关闭，队列仍保留（重新打开可继续）', 'info');
    }
}

// 同步开关外观（开=蓝色+文字在左，关=灰色+文字在右）
function syncBatchSwitch(on) {
    var sw = document.getElementById('batchSwitch');
    var txt = document.getElementById('batchSwitchText');
    if (!sw) return;
    if (on) { sw.classList.add('on'); } else { sw.classList.remove('on'); }
    sw.setAttribute('aria-checked', on ? 'true' : 'false');
    if (txt) txt.textContent = on ? '开' : '关';
}

// 页面初始化时恢复上次的开关状态
function restoreBatchSwitch() {
    var on = false;
    try { on = localStorage.getItem(BATCH_MODE_KEY) === '1'; } catch (e) {}
    window._ocrBatchActive = on;
    if (on && !window._ocrBatchQueue) window._ocrBatchQueue = [];
    syncBatchSwitch(on);
    renderBatchStrip();
}

// 把文件加入批量队列（图片进队列，CSV/Excel 等非图片逐张走原逻辑）
function addFilesToBatch(files) {
    if (!window._ocrBatchActive) enableBatchMode();
    if (!window._ocrBatchQueue) window._ocrBatchQueue = [];
    Array.prototype.slice.call(files || []).forEach(function(file) {
        var ext = (file.name.split('.').pop() || '').toLowerCase();
        if (ext === 'png' || ext === 'jpg' || ext === 'jpeg') {
            var reader = new FileReader();
            reader.onload = function(e) {
                window._ocrBatchQueue.push({
                    file: file, name: file.name,
                    dataUrl: e.target.result, thumbUrl: e.target.result
                });
                renderBatchStrip();
            };
            reader.onerror = function() { showToast('读取图片失败：' + file.name, 'error'); };
            reader.readAsDataURL(file);
        } else {
            processFile(file);
        }
    });
}

function removeBatchImage(idx) {
    if (!window._ocrBatchQueue) return;
    window._ocrBatchQueue.splice(idx, 1);
    renderBatchStrip();
}

function clearBatchQueue() {
    window._ocrBatchQueue = [];
    renderBatchStrip();
}

function renderBatchStrip() {
    var q = window._ocrBatchQueue || [];
    var sec = document.getElementById('ocrBatchSection');
    var strip = document.getElementById('ocrBatchStrip');
    var cnt = document.getElementById('ocrBatchCount');
    var cnt2 = document.getElementById('batchCount2');
    if (cnt) cnt.textContent = q.length;
    if (cnt2) cnt2.textContent = q.length;
    if (!sec) return;
    if (q.length === 0 || !window._ocrBatchActive) { sec.style.display = 'none'; return; }
    sec.style.display = 'block';
    if (!strip) return;
    var html = '';
    q.forEach(function(it, i) {
        html += '<div style="position:relative;width:64px;height:64px;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;background:#fff;">'
            + '<img src="' + it.thumbUrl + '" style="width:100%;height:100%;object-fit:cover;" alt="">'
            + '<button onclick="removeBatchImage(' + i + ')" style="position:absolute;top:2px;right:2px;width:18px;height:18px;line-height:16px;padding:0;border:none;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;font-size:12px;">✕</button>'
            + '</div>';
    });
    strip.innerHTML = html;
}

function updateReviewBtn() {
    var el = document.getElementById('reviewCount');
    if (el) el.textContent = (window._previewBills || []).length;
}

// 批量调度：每张图一个独立上下文（key/img/resolve/timer），
// 避免上一张图「迟到的完成回调」把下一张图提前结束（会导致结果串图、只留一张）
function _newBatchCtx(key, img, resolve) {
    return { key: key, img: img || '', done: false, resolve: resolve, timer: null };
}

// 收集单张识别结果（processImageOCR 在批量模式下会把 showPreview 重定向到这里）
function _ocrBatchSinkFn(bills, text) {
    var ctx = window._ocrBatchCtx;
    var key = (ctx && ctx.key) || window._currentBatchImgKey || ('img_' + Date.now());
    var img = (ctx && ctx.img) || window._currentBatchImgDataUrl || '';
    // 同一张图可能因二次精细识别产生两次结果，用 key 去重，保留最后一次
    window._ocrBatchAccum = (window._ocrBatchAccum || []).filter(function(b) { return b._batchImgKey !== key; });
    (bills || []).forEach(function(b) {
        if (!b) return;
        b._srcText = (text || window._ocrLastText || '');
        b._srcImg = img;
        b._verified = false;
        b._batchImgKey = key;
        window._ocrBatchAccum.push(b);
    });
    // 注意：这里不结束该张图。等整条处理链走完再结束，保证严格串行、结果不串图。
}

// 结束当前这张图：只认自己那一份 ctx；重复调用 / 上一张的迟到调用一律忽略
function _finishBatchImage(ctx) {
    if (!ctx) ctx = window._ocrBatchCtx;
    if (!ctx || ctx.done) return;
    if (window._ocrBatchCtx !== ctx) return;
    ctx.done = true;
    if (ctx.timer) { try { clearTimeout(ctx.timer); } catch (e) {} }
    var r = ctx.resolve;
    window._ocrBatchCtx = null;
    window._ocrBatchResolve = null;
    if (r) { try { r(); } catch (e) {} }
}

function _runOneImage(file, key, img) {
    return new Promise(function(resolve) {
        var ctx = _newBatchCtx(key, img, resolve);
        window._ocrBatchCtx = ctx;
        window._ocrBatchResolve = resolve;
        window._currentBatchImgKey = key;
        window._currentBatchImgDataUrl = img || '';
        // 看门狗：万一识别接口挂住，也不会卡死整批
        ctx.timer = setTimeout(function() {
            if (ctx.done) return;
            console.warn('[批量识别] ' + key + ' 超时（180s），跳过');
            _finishBatchImage(ctx);
        }, 180000);
        try {
            processImageOCR(file);
        } catch (e) {
            console.warn('[批量识别] ' + key + ' 抛错', e);
            _finishBatchImage(ctx);
        }
    });
}

// 批量识别：append=true 时不清空已有结果，只把新识别的追加进来（用于重试失败的几张）
async function startBatchOCR(append) {
    var queue = window._ocrBatchQueue || [];
    if (!queue.length) { showToast('队列为空，请先添加图片', 'info'); return; }
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); return; }
    // 清空上一次预览（追加模式保留）
    if (!append) {
        window._previewBills = [];
        window._dupResults = [];
        window._ocrBatchAccum = [];
        window._ocrBatchFailItems = [];
        window._rvVerified = {};   // 新一批 = 新的核对进度
    }
    window._ocrBatchFail = 0;
    window._ocrBatchFailKeys = [];
    var total = queue.length;
    var baseKey = append ? ('img_r' + Date.now()) : '';
    window._ocrBatchMode = true;
    window._ocrBatchSink = _ocrBatchSinkFn;
    var prog = document.getElementById('ocrProgress');
    var ptext = document.getElementById('ocrProgressText');
    if (prog) prog.style.display = 'flex';
    for (var i = 0; i < total; i++) {
        var item = queue[i];
        var key = baseKey ? (baseKey + '_' + i) : ('img_' + i);
        var before = window._ocrBatchAccum.length;
        updateBatchProgressUI(i, total, item, i, window._ocrBatchAccum.length);
        if (i === 0 && _ocrEngine === 'browser') {
            var engEl = document.getElementById('ocrBatchProgEngine');
            if (engEl) engEl.textContent = '首次加载本地模型，较慢属正常…';
        }
        await _runOneImage(item.file, key, item.dataUrl || '');
        if (window._ocrBatchAccum.length === before) {
            // 这张图没识别出账单 → 记录明细，结束后告诉用户是哪几张
            window._ocrBatchFail++;
            window._ocrBatchFailKeys.push(i + 1);
            window._ocrBatchFailItems = window._ocrBatchFailItems || [];
            window._ocrBatchFailItems.push({
                no: item.no || (i + 1),
                name: item.name || ('第 ' + (i + 1) + ' 张'),
                dataUrl: item.dataUrl || '',
                thumbUrl: item.thumbUrl || item.dataUrl || '',
                file: item.file
            });
        }
    }
    window._ocrBatchMode = false;
    window._ocrBatchSink = null;
    window._ocrBatchCtx = null;
    window._currentBatchImgKey = null;
    window._currentBatchImgDataUrl = '';
    if (prog) prog.style.display = 'none';
    if (typeof resetOCREngineToDefault === 'function') resetOCREngineToDefault();
    // 渲染完整预览表
    showPreview(window._ocrBatchAccum, userId);
    // 统计识别成功的图片张数（按分组 key 去重）
    var okKeys = {};
    (window._ocrBatchAccum || []).forEach(function (b) { if (b && b._batchImgKey) okKeys[b._batchImgKey] = 1; });
    var okImgs = Object.keys(okKeys).length;
    window._ocrBatchOkImgs = okImgs;
    window._ocrBatchTotalImgs = total;
    renderBatchFailPanel();
    if (window._ocrBatchFail > 0) {
        showToast((append ? '重试完成' : '批量识别完成') + '：共 ' + total + ' 张，识别成功 ' + okImgs
            + ' 张，' + window._ocrBatchFail + ' 张没识别出账单（见下方失败清单，可单独重识别）', 'info');
    } else {
        showToast((append ? '重试完成' : '批量识别完成') + '：共 ' + total + ' 张，全部识别成功（' + window._ocrBatchAccum.length + ' 条）', 'success');
    }
    // 清空队列 UI（开关状态保持不变，方便继续添加）
    window._ocrBatchQueue = [];
    renderBatchStrip();
    updateReviewBtn();
    // 批量识别完成后直接进入逐张核对
    if (window._ocrBatchAccum.length) {
        setTimeout(function () { openReviewOverlay(); }, 300);
    }
}

// ==================== 批量识别进度 ====================
// 设置识别进度文案：批量模式下不覆盖「第 X 张 / 共 N 张」的主文案，引擎提示放到副信息里
function _setOcrProgressText(text) {
    var el = document.getElementById('ocrProgressText');
    if (!el) return;
    if (window._ocrBatchMode) {
        var sub = document.getElementById('ocrBatchProgEngine');
        if (sub) sub.textContent = text || '';
        return;
    }
    el.textContent = text;
}

// 刷新批量识别进度面板：当前第几张、当前图缩略图、进度条、已识别条数
function updateBatchProgressUI(idx, total, item, doneCount, billCount) {
    var box = document.getElementById('ocrBatchProgress');
    if (!box) return;
    box.style.display = 'block';
    var title = '正在识别第 ' + (idx + 1) + ' 张 / 共 ' + total + ' 张';
    var t = document.getElementById('ocrBatchProgTitle');
    if (t) t.textContent = title;
    var p = document.getElementById('ocrProgressText');
    if (p) p.textContent = title;
    var n = document.getElementById('ocrBatchProgName');
    if (n) n.textContent = (item && item.name) ? item.name : '';
    var th = document.getElementById('ocrBatchProgThumb');
    if (th) th.src = (item && (item.thumbUrl || item.dataUrl)) || '';
    var bar = document.getElementById('ocrBatchProgBar');
    if (bar) bar.style.width = Math.max(2, Math.round((idx / total) * 100)) + '%';
    var st = document.getElementById('ocrBatchProgStat');
    if (st) st.textContent = '已完成 ' + doneCount + ' 张 · 已识别 ' + billCount + ' 条账单';
}

// ==================== 批量识别失败清单 ====================
// 渲染「哪几张没识别出账单」的清单（带缩略图，可单独重试）
function renderBatchFailPanel() {
    var panel = document.getElementById('ocrBatchFailPanel');
    var strip = document.getElementById('ocrBatchFailStrip');
    if (!panel) return;
    var items = window._ocrBatchFailItems || [];
    if (!items.length) { panel.style.display = 'none'; return; }
    panel.style.display = 'block';

    var cEl = document.getElementById('ocrFailCount');
    if (cEl) cEl.textContent = items.length;
    var tEl = document.getElementById('ocrFailTotal');
    if (tEl) tEl.textContent = window._ocrBatchTotalImgs || 0;
    var okEl = document.getElementById('ocrFailOk');
    if (okEl) okEl.textContent = window._ocrBatchOkImgs || 0;
    var rcEl = document.getElementById('ocrFailRetryCount');
    if (rcEl) rcEl.textContent = items.length;
    if (!strip) return;

    var html = '';
    items.forEach(function (it, i) {
        html += '<div style="position:relative;width:76px;border:1px solid #fca5a5;border-radius:8px;overflow:hidden;background:#fff;">'
            + '<img src="' + it.thumbUrl + '" title="' + escapeHtml(it.name) + '" style="width:76px;height:76px;object-fit:cover;display:block;" alt="">'
            + '<div style="position:absolute;left:0;right:0;bottom:0;background:rgba(0,0,0,.62);color:#fff;font-size:10px;line-height:1.5;padding:2px 3px;text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">第 ' + it.no + ' 张</div>'
            + '<button onclick="retryOneFailedBatchImage(' + i + ')" title="只重新识别这一张" style="position:absolute;top:2px;left:2px;padding:1px 4px;border:none;border-radius:4px;background:rgba(47,128,237,.92);color:#fff;cursor:pointer;font-size:10px;">🎯</button>'
            + '<button onclick="removeFailedBatchImage(' + i + ')" title="这张确实没有账单，忽略它" style="position:absolute;top:2px;right:2px;width:18px;height:18px;line-height:16px;padding:0;border:none;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;font-size:12px;">✕</button>'
            + '</div>';
    });
    strip.innerHTML = html;
}

// 重试所有失败图片（结果追加到已识别账单里）
function retryFailedBatchImages() {
    var items = window._ocrBatchFailItems || [];
    if (!items.length) { showToast('没有需要重试的图片', 'info'); return; }
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); return; }
    window._ocrBatchFailItems = [];
    window._ocrBatchQueue = items.map(function (it) {
        return { file: it.file, name: it.name, dataUrl: it.dataUrl, thumbUrl: it.thumbUrl, no: it.no };
    });
    renderBatchStrip();
    startBatchOCR(true);
}

// 只重识别一张
function retryOneFailedBatchImage(i) {
    var items = window._ocrBatchFailItems || [];
    var it = items[i];
    if (!it) return;
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); return; }
    items.splice(i, 1);
    window._ocrBatchFailItems = items;
    window._ocrBatchQueue = [{ file: it.file, name: it.name, dataUrl: it.dataUrl, thumbUrl: it.thumbUrl, no: it.no }];
    renderBatchStrip();
    startBatchOCR(true);
}

// 忽略某张失败图片（确认它本来就没有账单）
function removeFailedBatchImage(i) {
    var items = window._ocrBatchFailItems || [];
    if (!items[i]) return;
    items.splice(i, 1);
    window._ocrBatchFailItems = items;
    renderBatchFailPanel();
}

// 忽略全部失败图片
function clearFailedBatchImages() {
    window._ocrBatchFailItems = [];
    renderBatchFailPanel();
    showToast('已忽略这些图片', 'info');
}

// ==================== 逐张核对（左=原图，右=该图的识别结果） ====================
// 同一张图识别出来的账单归为一组
function _rvGroupKeyOf(b) {
    if (!b) return '__none__';
    if (b._batchImgKey) return b._batchImgKey;
    if (b._srcImg) return 'img_' + b._srcImg.length + '_' + b._srcImg.slice(-64);
    // 原图丢了也尽量按原始识别文本分组，避免所有行塌成一组
    if (b._srcText) return 'txt_' + b._srcText.length + '_' + _rvHash(b._srcText);
    return '__none__';
}

// 简易字符串哈希（仅用于分组 key，不追求强度）
function _rvHash(s) {
    var h = 0, i;
    s = String(s || '');
    for (i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
    return Math.abs(h).toString(36);
}

function buildReviewGroups() {
    var bills = window._previewBills || [];
    var verifiedMap = window._rvVerified || {};
    var map = {}, order = [];
    bills.forEach(function(b, i) {
        var k = _rvGroupKeyOf(b);
        if (!map[k]) {
            map[k] = { key: k, img: b._srcImg || '', rows: [], verified: !!verifiedMap[k] };
            order.push(k);
        }
        if (!map[k].img && b._srcImg) map[k].img = b._srcImg;
        map[k].rows.push({ b: b, gi: i });
    });
    return order.map(function(k) { return map[k]; });
}

function openReviewOverlay() {
    var bills = window._previewBills || [];
    if (!bills.length) { showToast('没有可核对的账单', 'info'); return; }
    window._reviewIdx = 0;
    window._rvZoom = false;
    var ov = document.getElementById('reviewOverlay');
    if (ov) ov.style.display = 'flex';
    renderReview();
}

// 取某条账单当前生效的账单户（优先账单自带 userId，否则用本次导入的目标账单户）
function _rvUserOf(b) {
    var uid = (b && b.userId) || window._previewUserId || '';
    var list = (typeof APP_DATA !== 'undefined' && APP_DATA.billUsers) ? APP_DATA.billUsers : [];
    for (var i = 0; i < list.length; i++) {
        if (list[i].id === uid) {
            return { id: list[i].id, name: list[i].name, color: list[i].color || '#999' };
        }
    }
    if (uid) return { id: uid, name: '未知账单户', color: '#999' };
    return { id: '', name: '未选账单户', color: '#999' };
}

// 单行 HTML：日期 / 账单户 / 收支 / 金额 / 备注（全部可改）
function _rvRowHtml(b, gi) {
    var type = b.type || '支出';
    var cls = type === '收入' ? 'inc' : (type === '结余' ? 'bal' : 'exp');
    var sign = (typeof _amountSignOf === 'function') ? _amountSignOf(type) : (type === '收入' ? '+' : '-');
    var u = _rvUserOf(b);
    var opts = '';
    ['支出', '收入', '结余'].forEach(function(t) {
        opts += '<option value="' + t + '"' + (type === t ? ' selected' : '') + '>' + t + '</option>';
    });
    return '<div class="rv-row' + (b._verified ? ' verified' : '') + '" data-gi="' + gi + '">' +
        '<input class="rv-in rv-date" type="date" value="' + (b.date || '') + '" onchange="rvEdit(' + gi + ',\'date\',this)" onkeydown="rvEnterNext(event,this)">' +
        '<span class="rv-user-badge" style="background:' + u.color + ';" title="点击更改这一条的账户号" onclick="rvPickUser(' + gi + ', this)">' +
            '<span class="rv-user-txt">' + _escAttr(u.name) + '</span><i class="rv-user-pen">✎</i></span>' +
        '<select class="rv-in rv-type" onchange="rvEdit(' + gi + ',\'type\',this)">' + opts + '</select>' +
        '<input class="rv-in rv-amount ' + cls + '" type="text" inputmode="decimal" value="' + sign + _formatAmount(b.amount) + '" onchange="rvEdit(' + gi + ',\'amount\',this)" onkeydown="rvEnterNext(event,this)">' +
        '<input class="rv-in rv-note" type="text" value="' + _escAttr(b.note || '') + '" onchange="rvEdit(' + gi + ',\'note\',this)" onkeydown="rvEnterNext(event,this)">' +
        '<button class="rv-del" title="删除这条（识别错的整行）" onclick="rvDeleteRow(' + gi + ')">✕</button>' +
        '</div>';
}

function renderReview() {
    var bills = window._previewBills || [];
    var ov = document.getElementById('reviewOverlay');
    if (!bills.length) { if (ov) ov.style.display = 'none'; return; }

    var groups = buildReviewGroups();
    window._reviewGroups = groups;
    var total = groups.length;
    var gi = window._reviewIdx || 0;
    if (gi >= total) gi = total - 1;
    if (gi < 0) gi = 0;
    window._reviewIdx = gi;
    var g = groups[gi];
    if (!g) { if (ov) ov.style.display = 'none'; return; }

    var verifiedCount = groups.filter(function(x) { return x.verified; }).length;
    var vcEl = document.getElementById('rvVerifiedCount');
    if (vcEl) vcEl.textContent = '已核对 ' + verifiedCount + ' / ' + total;
    var idxEl = document.getElementById('rvIdx'); if (idxEl) idxEl.textContent = (gi + 1) + ' / ' + total;
    var idxTopEl = document.getElementById('rvIdxTop'); if (idxTopEl) idxTopEl.textContent = (gi + 1) + ' / ' + total;
    var rcEl = document.getElementById('rvRowCount'); if (rcEl) rcEl.textContent = g.rows.length;

    // 左：原图（不是识别结果）
    var imgEl = document.getElementById('rvImg');
    var noImg = document.getElementById('rvNoImg');
    var boxEl = document.getElementById('rvImgBox');
    if (imgEl) {
        if (g.img) {
            imgEl.src = g.img;
            imgEl.style.display = 'block';
            if (noImg) noImg.style.display = 'none';
        } else {
            imgEl.style.display = 'none';
            imgEl.removeAttribute('src');
            if (noImg) noImg.style.display = 'block';
        }
    }
    if (boxEl) { if (window._rvZoom && g.img) { boxEl.classList.add('zoomed'); } else { boxEl.classList.remove('zoomed'); } }

    // 右：这张图识别出的账单，逐行可改
    var rowsEl = document.getElementById('rvRows');
    if (rowsEl) {
        var html = '<div class="rv-row rv-row-head">' +
            '<span>日期</span><span>账单户</span><span>收支</span><span>金额</span><span>备注</span><span></span>' +
            '</div>';
        g.rows.forEach(function(it) { html += _rvRowHtml(it.b, it.gi); });
        rowsEl.innerHTML = html;
    }

    var vbtn = document.getElementById('rvVerifyBtn');
    if (vbtn) {
        if (g.verified) { vbtn.classList.add('done'); vbtn.textContent = '✓ 本张已核对'; }
        else { vbtn.classList.remove('done'); vbtn.textContent = '○ 本张已核对 →'; }
        vbtn.title = g.verified
            ? '已核对；再次点击可取消标记（不会翻页）'
            : '标记本张已核对，并自动进入下一张';
    }
    var prevBtn = document.getElementById('rvPrev'); if (prevBtn) prevBtn.disabled = (gi <= 0);
    var nextBtn = document.getElementById('rvNext'); if (nextBtn) nextBtn.disabled = (gi >= total - 1);
    // 顶部同款翻页按钮
    var prevTop = document.getElementById('rvPrevTop'); if (prevTop) prevTop.disabled = (gi <= 0);
    var nextTop = document.getElementById('rvNextTop'); if (nextTop) nextTop.disabled = (gi >= total - 1);

    // 未识别成功的图片提示条
    var failBar = document.getElementById('rvFailBar');
    if (failBar) {
        var fc = (window._ocrBatchFailItems || []).length;
        failBar.style.display = fc ? 'flex' : 'none';
        var fnEl = document.getElementById('rvFailNum');
        if (fnEl) fnEl.textContent = fc;
    }
}

// 从核对浮层跳回导入弹窗的「未识别清单」
function rvShowFailPanel() {
    closeReviewOverlay();
    var modal = document.getElementById('importModal');
    if (modal && !modal.classList.contains('active')) openModal('importModal');
    setTimeout(function () {
        var p = document.getElementById('ocrBatchFailPanel');
        if (p) {
            try { p.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { try { p.scrollIntoView(); } catch (e2) {} }
        }
    }, 150);
}

function reviewNav(dir) {
    var total = (window._reviewGroups || []).length || 1;
    var gi = (window._reviewIdx || 0) + dir;
    if (gi < 0) gi = 0;
    if (gi >= total) gi = total - 1;
    window._reviewIdx = gi;
    window._rvZoom = false;
    renderReview();
}

// 回车 = 提交当前格并失焦（触发 change）
function rvEnterNext(e, el) {
    if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
}

// 修改某一行的某个字段
function rvEdit(gi, field, el) {
    var bills = window._previewBills || [];
    var b = bills[gi];
    if (!b) return;
    var val = el.value;

    if (field === 'date') {
        b.date = val;
        el.classList.remove('rv-bad');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) { el.classList.add('rv-bad'); showToast('日期格式应为 YYYY-MM-DD', 'error'); }
    } else if (field === 'type') {
        b.type = val;
        var row = el.parentNode;
        var amt = row ? row.querySelector('.rv-amount') : null;
        if (amt) {
            amt.value = _amountSignOf(val) + _formatAmount(b.amount);
            amt.className = 'rv-in rv-amount ' + (val === '收入' ? 'inc' : (val === '结余' ? 'bal' : 'exp'));
        }
    } else if (field === 'amount') {
        updatePreviewAmount(gi, val);
        el.value = _amountSignOf(b.type) + _formatAmount(b.amount);
    } else if (field === 'note') {
        b.note = val;
    }

    if (typeof recheckDuplicates === 'function') recheckDuplicates();
}

// ==================== 核对界面：补录漏识别的账单 ====================
// 展开/收起补录表单
function rvToggleAddRow() {
    var form = document.getElementById('rvAddForm');
    var btn = document.getElementById('rvAddToggle');
    if (!form) return;
    if (form.style.display !== 'none') {
        form.style.display = 'none';
        if (btn) btn.textContent = '＋ 补录一条账单（图片里有、但没识别出来的可以手动加）';
        return;
    }
    // 初始化：日期默认今天、账单户默认当前账户、收支默认收入
    var dateEl = document.getElementById('rvAddDate');
    if (dateEl && !dateEl.value) dateEl.value = new Date().toISOString().slice(0, 10);
    var userEl = document.getElementById('rvAddUser');
    if (userEl) {
        var users = (typeof APP_DATA !== 'undefined' && APP_DATA.billUsers) ? APP_DATA.billUsers : [];
        userEl.innerHTML = '';
        users.forEach(function (u) {
            var o = document.createElement('option');
            o.value = u.id;
            o.textContent = u.name;
            userEl.appendChild(o);
        });
        var g = _rvCurrentGroup();
        var cur = (g && g.rows.length) ? _rvUserOf(g.rows[0].b).id : '';
        if (cur && users.some(function (u) { return u.id === cur; })) userEl.value = cur;
        else if (window._previewUserId) userEl.value = window._previewUserId;
    }
    var typeEl = document.getElementById('rvAddType');
    if (typeEl) typeEl.value = '收入';
    form.style.display = 'flex';
    if (btn) btn.textContent = '收起补录';
    var amtEl = document.getElementById('rvAddAmount');
    if (amtEl) { amtEl.value = ''; amtEl.focus(); }
}

// 添加一条补录账单到当前这张图
function rvAddManualRow() {
    var bills = window._previewBills;
    if (!bills) bills = window._previewBills = [];
    var typeEl = document.getElementById('rvAddType');
    var amtEl = document.getElementById('rvAddAmount');
    var dateEl = document.getElementById('rvAddDate');
    var userEl = document.getElementById('rvAddUser');
    var noteEl = document.getElementById('rvAddNote');

    var type = typeEl ? typeEl.value : '收入';
    var amount = parseFloat(amtEl ? amtEl.value : '');
    if (!amount || isNaN(amount)) { showToast('请填写有效金额', 'error'); return; }
    amount = Math.abs(amount);
    if (type !== '结余' && amount === 0) { showToast('金额不能为 0', 'error'); return; }
    var date = (dateEl && dateEl.value) ? dateEl.value : new Date().toISOString().slice(0, 10);
    var uid = (userEl && userEl.value) ? userEl.value : (window._previewUserId || '');
    if (!uid) { showToast('请先选择账单户', 'error'); return; }
    var note = noteEl ? (noteEl.value || '') : '';

    var bill = {
        date: date,
        type: type,
        amount: amount,
        note: note,
        userId: uid,
        source: '手动补录',
        createdAt: Date.now(),
        updatedAt: new Date().toISOString()
    };
    // 归属当前这张图，和其它识别结果一起核对/导入
    var g = _rvCurrentGroup();
    if (g) {
        bill._batchImgKey = g.key;
        bill._srcImg = g.img;
        var raw = _rvGroupRawText(g);
        if (raw) bill._srcText = raw;
    }
    bills.push(bill);

    // 收起表单 + 刷新核对列表与背后预览
    var form = document.getElementById('rvAddForm');
    if (form) form.style.display = 'none';
    var btn = document.getElementById('rvAddToggle');
    if (btn) btn.textContent = '＋ 补录一条账单（图片里有、但没识别出来的可以手动加）';
    if (noteEl) noteEl.value = '';

    renderReview();
    if (typeof showPreview === 'function') showPreview(bills, window._previewUserId);
    showToast('已补录 1 条' + type + '（' + amount.toFixed(2) + '）', 'success');
}

// ==================== 核对界面：复制图片文本 ====================
// 取当前正在核对的那张图
function _rvCurrentGroup() {
    var groups = (window._reviewGroups && window._reviewGroups.length) ? window._reviewGroups : buildReviewGroups();
    return groups[window._reviewIdx || 0] || null;
}

// 当前这张图的 OCR 原始文字（同一张图的账单共用同一份原文）
function _rvGroupRawText(g) {
    if (!g) return '';
    var text = '';
    g.rows.forEach(function (it) {
        var t = it.b && it.b._srcText;
        if (t && text.indexOf(t) === -1) text = t;
    });
    return text || '';
}

// 通用复制（优先 Clipboard API，失败回退 execCommand）
function _rvCopyToClipboard(text, okMsg) {
    function fallback() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0px';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, 999999);
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        showToast(ok ? okMsg : '复制失败，请手动选择文本复制', ok ? 'success' : 'error');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
            showToast(okMsg, 'success');
        }).catch(fallback);
    } else {
        fallback();
    }
}

// 复制当前这张图片里的原始文字（OCR 原文）
function rvCopyRawText() {
    var g = _rvCurrentGroup();
    if (!g) { showToast('没有可复制的图片', 'info'); return; }
    var text = _rvGroupRawText(g);
    if (!text) { showToast('这张图没有留存原始文本', 'info'); return; }
    _rvCopyToClipboard(text, '图片文本已复制（' + text.length + ' 字）');
}

// 复制当前这张图识别出的账单（制表符分隔，可直接粘到 Excel）
function rvCopyResultText() {
    var g = _rvCurrentGroup();
    if (!g || !g.rows.length) { showToast('这张图没有识别结果', 'info'); return; }
    var lines = ['日期\t账单户\t收支\t金额\t备注'];
    g.rows.forEach(function (it) {
        var b = it.b || {};
        var u = _rvUserOf(b);
        var sign = b.type === '收入' ? '+' : (b.type === '结余' ? '' : '-');
        var amt = (typeof _formatAmount === 'function') ? _formatAmount(b.amount) : String(b.amount || '');
        lines.push([b.date || '', u.name, b.type || '', sign + amt, b.note || ''].join('\t'));
    });
    _rvCopyToClipboard(lines.join('\n'), '识别结果已复制（' + g.rows.length + ' 条）');
}

// ==================== 核对界面：更改账户号 ====================
// 说明：这里的改动只作用于「逐张核对」里的识别结果（window._previewBills），
//       不会去动已经入库的账单；导入时每条账单按自己的 userId 归属。

// 关闭弹出的账单户小菜单
function _rvCloseUserPopup() {
    var pop = document.getElementById('rvUserPopup');
    if (pop) pop.remove();
    if (window._rvPopupCloser) {
        document.removeEventListener('pointerdown', window._rvPopupCloser, true);
        window._rvPopupCloser = null;
    }
}

// 单条更改：点行内账户徽章 → 弹出账单户列表
function rvPickUser(gi, el) {
    _rvCloseUserPopup();
    var bills = window._previewBills || [];
    if (!bills[gi]) return;
    var users = (typeof APP_DATA !== 'undefined' && APP_DATA.billUsers) ? APP_DATA.billUsers : [];
    if (!users.length) { showToast('还没有账单户，请先到设置里添加', 'info'); return; }

    var html = '<div class="rv-user-popup-title">把这一条改为</div>';
    users.forEach(function (u) {
        html += '<button class="rv-user-item" onclick="rvApplyUser(' + gi + ',\'' + u.id + '\')">' +
            '<i class="rv-user-dot" style="background:' + (u.color || '#999') + '"></i>' +
            '<span class="rv-user-item-txt">' + _escAttr(u.name) + '</span></button>';
    });

    var pop = document.createElement('div');
    pop.id = 'rvUserPopup';
    pop.className = 'rv-user-popup';
    pop.innerHTML = html;
    pop.style.position = 'fixed';
    pop.style.left = '0px';
    pop.style.top = '0px';
    document.body.appendChild(pop);

    var r = el.getBoundingClientRect();
    var pw = pop.offsetWidth, ph = pop.offsetHeight;
    var left = r.left;
    if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
    if (left < 8) left = 8;
    var top = r.bottom + 6;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';

    setTimeout(function () {
        var closer = function (ev) {
            if (pop && pop.contains(ev.target)) return;
            _rvCloseUserPopup();
        };
        window._rvPopupCloser = closer;
        document.addEventListener('pointerdown', closer, true);
    }, 0);
}

// 应用单条账户号更改
function rvApplyUser(gi, uid) {
    var bills = window._previewBills || [];
    var b = bills[gi];
    if (!b) return;
    b.userId = uid;
    _rvCloseUserPopup();
    renderReview();
    if (typeof showPreview === 'function') showPreview(bills, window._previewUserId);
    showToast('这一条已改为【' + _billUserName(uid) + '】', 'success');
}

// 打开「批量更改账户号」弹窗
function rvOpenBatchUserModal() {
    var bills = window._previewBills || [];
    if (!bills.length) { showToast('没有可更改的账单', 'info'); return; }
    var groups = (window._reviewGroups && window._reviewGroups.length) ? window._reviewGroups : buildReviewGroups();
    var g = groups[window._reviewIdx || 0];
    var pageCount = g ? g.rows.length : 0;
    var allCount = bills.length;

    var elPage = document.getElementById('rvScopePage');
    var elAll = document.getElementById('rvScopeAll');
    if (elPage && elAll) {
        if (pageCount > 0 && pageCount === allCount) { elPage.checked = true; elAll.checked = false; }
        else { elPage.checked = false; elAll.checked = true; }
    }
    var c1 = document.getElementById('rvScopePageCount'); if (c1) c1.textContent = pageCount;
    var c2 = document.getElementById('rvScopeAllCount'); if (c2) c2.textContent = allCount;

    var sel = document.getElementById('rvBatchUserSelect');
    if (sel) {
        var users = (typeof APP_DATA !== 'undefined' && APP_DATA.billUsers) ? APP_DATA.billUsers : [];
        sel.innerHTML = '';
        users.forEach(function (u) {
            var o = document.createElement('option');
            o.value = u.id;
            o.textContent = u.name;
            sel.appendChild(o);
        });
        var cur = (g && g.rows.length) ? _rvUserOf(g.rows[0].b).id : '';
        if (cur && users.some(function (u) { return u.id === cur; })) sel.value = cur;
        else if (window._previewUserId) sel.value = window._previewUserId;
    }
    var hint = document.getElementById('rvBatchUserHint');
    if (hint) hint.textContent = '只改核对界面里的识别结果，不会动已入库的账单。';
    openModal('rvBatchUserModal');
}

function closeRvBatchUserModal() {
    closeModal('rvBatchUserModal');
}

// 应用批量更改（范围：本页 / 导入的所有账单）
function rvApplyBatchUser() {
    var bills = window._previewBills || [];
    if (!bills.length) { closeRvBatchUserModal(); return; }
    var sel = document.getElementById('rvBatchUserSelect');
    var uid = sel ? sel.value : '';
    if (!uid) { showToast('请选择要改成的账单户', 'error'); return; }

    var elAll = document.getElementById('rvScopeAll');
    var scope = (elAll && elAll.checked) ? 'all' : 'page';

    var groups = (window._reviewGroups && window._reviewGroups.length) ? window._reviewGroups : buildReviewGroups();
    var g = groups[window._reviewIdx || 0];
    var targets = [];
    if (scope === 'all') {
        bills.forEach(function (b) { targets.push(b); });
        // 整批都归到这个账单户 → 同步导入目标
        window._previewUserId = uid;
        var impSel = document.getElementById('importUser');
        if (impSel) impSel.value = uid;
    } else {
        if (!g || !g.rows.length) { showToast('当前这张图没有账单', 'info'); return; }
        g.rows.forEach(function (it) { if (it.b) targets.push(it.b); });
    }
    targets.forEach(function (b) { b.userId = uid; });

    closeRvBatchUserModal();
    renderReview();
    if (typeof showPreview === 'function') showPreview(bills, window._previewUserId);
    showToast('已把 ' + targets.length + ' 条改为【' + _billUserName(uid) + '】', 'success');
}

// 删除识别错误的一行
function rvDeleteRow(gi) {
    var bills = window._previewBills || [];
    if (!bills[gi]) return;
    bills.splice(gi, 1);
    if (!bills.length) {
        closeReviewOverlay();
        showToast('已删除最后一条，预览已清空', 'info');
        return;
    }
    // 索引变了，整表和后台预览都要重排
    showPreview(bills, window._previewUserId);
    window._reviewIdx = Math.min(window._reviewIdx || 0, Math.max(0, buildReviewGroups().length - 1));
    renderReview();
    showToast('已删除 1 条', 'success');
}

// 标记 / 取消标记这张图已核对
// 需求：点击「本张已核对」= 标记已核对 + 直接进入下一张（连续核对更顺手）
//      再次点击（取消标记）不会跳页，避免来回跳动
function rvToggleVerified() {
    var groups = window._reviewGroups || [];
    var gi = window._reviewIdx || 0;
    var g = groups[gi];
    if (!g) return;
    var wasVerified = !!g.verified;
    g.verified = !g.verified;
    window._rvVerified = window._rvVerified || {};
    window._rvVerified[g.key] = g.verified;
    g.rows.forEach(function(it) { if (it.b) it.b._verified = g.verified; });

    if (!wasVerified && g.verified) {
        // 标记成功 → 自动翻到下一张
        if (gi < groups.length - 1) {
            window._reviewIdx = gi + 1;
            window._rvZoom = false;
            renderReview();
            showToast('已核对第 ' + (gi + 1) + ' 张 · 进入第 ' + (gi + 2) + ' 张', 'success', 1600);
            return;
        }
        // 已经是最后一张
        renderReview();
        showToast('已核对第 ' + (gi + 1) + ' 张（已是最后一张）', 'success', 2200);
        return;
    }
    renderReview();
}

// 点击原图放大 / 还原
function rvToggleZoom() {
    var groups = window._reviewGroups || [];
    var g = groups[window._reviewIdx || 0];
    if (!g || !g.img) return;
    window._rvZoom = !window._rvZoom;
    var box = document.getElementById('rvImgBox');
    if (box) { if (window._rvZoom) { box.classList.add('zoomed'); } else { box.classList.remove('zoomed'); } }
}

// 兼容旧调用名
function toggleReviewVerified() { rvToggleVerified(); }
function reviewSaveField() { /* 旧版整体保存，已改为逐行即时保存 */ }

function closeReviewOverlay() {
    var ov = document.getElementById('reviewOverlay');
    if (ov) ov.style.display = 'none';
    window._rvZoom = false;
    _rvCloseUserPopup();
    // 核对过程中的修改同步回背后预览表（含重复检测）
    if (window._previewBills && window._previewBills.length) {
        showPreview(window._previewBills, window._previewUserId);
    }
}

// ==================== 粘贴功能 ====================
(function() {
    var pasteZone = document.getElementById('pasteZone');
    if (!pasteZone) return;
    pasteZone.addEventListener('click', function() { pasteZone.focus(); });
    pasteZone.addEventListener('paste', function(e) {
        e.preventDefault();
        var items = e.clipboardData.items;
        var handled = false;
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (item.type.indexOf('image') !== -1) {
                var blob = item.getAsFile();
                showPastedImage(blob);
                handled = true;
                break;
            } else if (item.type === 'text/plain') {
                item.getAsString(function(text) {
                    showPastedText(text);
                });
                handled = true;
                break;
            }
        }
        if (!handled) {
            // 尝试从clipboardData读取
            var text = e.clipboardData.getData('text/plain');
            if (text) showPastedText(text);
        }
    });
})();

function showPastedImage(blob) {
    var url = URL.createObjectURL(blob);
    document.getElementById('pastePlaceholder').style.display = 'none';
    document.getElementById('pastePreview').style.display = 'block';
    document.getElementById('pasteActions').style.display = 'flex';
    document.getElementById('pastePreviewLabel').textContent = '已粘贴截图';
    var imgEl = document.getElementById('pasteImage');
    imgEl.src = url;
    imgEl.style.display = 'block';
    document.getElementById('pasteText').style.display = 'none';
    window._pastedBlob = blob;
    window._pastedType = 'image';
}

function showPastedText(text) {
    if (!text || !text.trim()) return;
    document.getElementById('pastePlaceholder').style.display = 'none';
    document.getElementById('pastePreview').style.display = 'block';
    document.getElementById('pasteActions').style.display = 'flex';
    document.getElementById('pastePreviewLabel').textContent = '已粘贴文字';
    document.getElementById('pasteImage').style.display = 'none';
    var preEl = document.getElementById('pasteText');
    preEl.textContent = text;
    preEl.style.display = 'block';
    window._pastedText = text;
    window._pastedType = 'text';
}

function clearPasteContent() {
    document.getElementById('pastePlaceholder').style.display = '';
    document.getElementById('pastePreview').style.display = 'none';
    document.getElementById('pasteActions').style.display = 'none';
    document.getElementById('pasteImage').src = '';
    document.getElementById('pasteText').textContent = '';
    document.getElementById('pasteOcrProgress').style.display = 'none';
    window._pastedBlob = null;
    window._pastedText = null;
    window._pastedType = null;
}

function handlePastedContent() {
    // 立即显示处理中状态（让用户看到按钮在工作）
    var btn = document.querySelector('button[onclick="handlePastedContent()"]');
    var oldText = btn ? btn.textContent : '';
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ 解析中...';
        btn.style.opacity = '0.6';
    }

    var restore = function() {
        if (btn) {
            btn.disabled = false;
            btn.textContent = oldText || '🔍 解析粘贴内容';
            btn.style.opacity = '1';
        }
    };

    if (window._pastedType === 'image' && window._pastedBlob) {
        processImageOCR(window._pastedBlob);
        // OCR 是异步的，3秒后兜底恢复（识别结果/失败会有 UI 反馈）
        setTimeout(restore, 3000);
    } else if (window._pastedType === 'text' && window._pastedText) {
        try {
            parseTextContent(window._pastedText, '粘贴内容');
        } finally {
            // 文本解析是同步的，finally中立刻恢复
            restore();
        }
    } else {
        // 没有粘贴内容
        restore();
        showToast('请先粘贴截图或账单文字', 'error');
    }
}

// ==================== 文本解析（CSV/TXT/Excel/粘贴） ====================
function parseTextContent(text, sourceName) {
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); }

    var lines = text.split(/\n/).filter(function(l) { return l.trim(); });
    var bills = [];

    // 尝试多种解析策略
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;

        // 策略1: CSV格式 "日期,类型,金额,备注" 或 "日期,金额,备注"
        var parts = line.split(/[,，\t]/);
        if (parts.length >= 3) {
            var csvDate = parseDateStr(parts[0]);
            var csvAmount = extractAmount(parts[2] || parts[1]);
            if (csvDate && csvAmount) {
                var csvType = '支出';
                if (parts[1] && (parts[1].includes('收入') || parts[1].includes('入账'))) {
                    csvType = '收入';
                } else if (parts[2] && parts[2].startsWith('+')) {
                    csvType = '收入';
                }
                bills.push({
                    date: csvDate,
                    type: csvType,
                    amount: Math.abs(csvAmount),
                    note: parts.slice(csvType === '支出' ? 2 : 3).join(' ').trim() || (sourceName + '导入'),
                });
                continue;
            }
        }

        // 策略2: 微信/支付宝格式 "2024-01-15 支出 ¥250.00 餐饮"
        var wxMatch = line.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2})/);
        var amt = extractAmount(line);
        if (wxMatch && amt) {
            var wxDate = parseDateStr(wxMatch[1]);
            var wxType = '支出';
            if (line.indexOf('收入') !== -1 || line.indexOf('+') !== -1 || (line.indexOf('-') === -1 && amt > 0)) {
                wxType = '收入';
            } else if (line.indexOf('支出') !== -1 || line.indexOf('-') !== -1) {
                wxType = '支出';
            }
            var note = line.replace(wxMatch[0], '').replace(/[¥￥]\s*[\d,.]+/g, '').replace(/[+-]\s*/g, '').trim();
            if (!note) note = sourceName + '导入';
            bills.push({
                date: wxDate,
                type: wxType,
                amount: Math.abs(amt),
                note: note,
            });
            continue;
        }

        // 策略3: 简单金额行
        if (amt && !isNaN(amt)) {
            var note3 = line.replace(/[¥￥]\s*[\d,.]+/g, '').replace(/[+-]\s*/g, '').trim();
            bills.push({
                date: new Date().toISOString().split('T')[0],
                type: amt < 0 ? '支出' : '收入',
                amount: Math.abs(amt),
                note: note3 || (sourceName + '导入'),
            });
        }
    }

    if (bills.length === 0) {
        showToast('未能解析到账单数据，请检查格式', 'error');
        return;
    }

    // 预览
    showPreview(bills, userId);
}

// ============================================================
// 🔒【锁定】parseDateStr：微信账单列表日期解析（勿改，已精调）
//   支持格式：2024-01-15 / 08/08 / 8月6日 / 8月 6日 / 2024年8月9日
//   特点：容忍Tesseract识别出的中间空格、中文/斜杠/横杠日期
//   后续改其他格式时不要动此函数
// ============================================================
function parseDateStr(str) {
    if (!str) return null;
    str = str.trim();
    // 2024年01月15日 / 2024年1月15日
    var m2 = str.match(/(\d{4})年(\d{1,2})月(\d{1,2})日?/);
    if (m2) return m2[1] + '-' + m2[2].padStart(2, '0') + '-' + m2[3].padStart(2, '0');
    // 2024-01-15 / 2024/01/15 / 2024.01.15
    var m = str.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    // 1月15日 / 01-15 / 08/08 / 8月 6日（Tesseract中间可能有空格）
    m = str.match(/(\d{1,2})\s*[月\-\/]\s*(\d{1,2})\s*[日]?/);
    if (m) {
        var month = parseInt(m[1], 10), day = parseInt(m[2], 10);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            var now = new Date();
            var year = now.getFullYear();
            return year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
        }
    }
    return null;
}

function extractAmount(text) {
    if (!text) return null;
    // 修正OCR常见错误
    text = fixOCRCommonErrors(text);
    // 匹配带符号的金额：-396.00, +250.00, ¥396.00, 396.00
    var m = text.match(/[+\-]?\s*[¥￥]?\s*([\d,]+(?:\s+[\d,]+)*)(?:\.(\d{1,2}))?/);
    if (m) {
        var numStr = m[1].replace(/[\s,]/g, '');
        var dec = m[2] || '00';
        var val = parseFloat(numStr + '.' + dec);
        var fullMatch = m[0];
        if (fullMatch.trim().startsWith('-') || text.indexOf('支出') !== -1) {
            return -Math.abs(val);
        }
        return val;
    }
    return null;
}

function fixOCRCommonErrors(text) {
    if (!text) return text;
    // 合并被空格分割的数字
    text = text.replace(/(\d)\s+(\d{3})([\.\s]\d{2}\b)/g, '$1$2$3');
    text = text.replace(/(\d)\s+(\d)(\d{2})([\.\s]\d{2}\b)/g, '$1$2$3$4');
    // 修正常见OCR混淆
    text = text.replace(/[oO]/g, '0').replace(/[lI]/g, '1').replace(/[sS]/g, '5');
    return text;
}

// ===== Excel 智能解析 =====
function parseExcelRows(rows, sourceName, userId) {
    if (!rows || !Array.isArray(rows)) { showToast('Excel读取异常', 'error'); return; }
    var cleanRows = rows.filter(function(r) {
        return Array.isArray(r) && r.some(function(c) { return c !== '' && c !== null && c !== undefined; });
    });
    if (cleanRows.length === 0) { showToast('Excel中没有有效数据', 'error'); return; }
    window._previewUserId = userId;

    var headerIdx = 0;
    var headers = [];
    for (var i = 0; i < Math.min(cleanRows.length, 20); i++) {
        var rowText = cleanRows[i].join(' ').replace(/\s+/g, '');
        if (/日期|时间|备注|类型|金额|收入|支出|进出|方向|收支|说明|摘要|交易|类别|分类/i.test(rowText)) {
            headerIdx = i;
            headers = cleanRows[i].map(function(c) { return String(c).trim(); });
            break;
        }
    }

    if (headers.length === 0) {
        parseExcelAsSimple(cleanRows, sourceName);
        return;
    }

    var colMap = { dateCol: -1, noteCol: -1, amountCol: -1, incomeCol: -1, expenseCol: -1, typeCol: -1 };

    headers.forEach(function(h, idx) {
        var hLower = h.toLowerCase();
        if (colMap.dateCol === -1 && /日期|时间|date|time/i.test(hLower)) colMap.dateCol = idx;
        if (colMap.noteCol === -1 && /备注|说明|摘要|交易|商户|类别|分类|note|desc|memo|remark/i.test(hLower)) colMap.noteCol = idx;
        if (colMap.amountCol === -1 && /^金额$|^余额$|^发生额$/i.test(hLower)) colMap.amountCol = idx;
        if (colMap.incomeCol === -1 && /^收(?:入|进|账)?(?:\s*[（(].*?[）)])?$|^进账$|^入账$|^income$/i.test(hLower)) colMap.incomeCol = idx;
        if (colMap.expenseCol === -1 && /^支(?:出|付)?(?:\s*[（(].*?[）)])?$|^出账$|^付款$|^消费$|^expense$/i.test(hLower)) colMap.expenseCol = idx;
        if (colMap.typeCol === -1 && /^类型$|^方向$|^收支$|^进出$/i.test(hLower)) colMap.typeCol = idx;
    });

    // 宽松匹配补漏
    headers.forEach(function(h, idx) {
        if (colMap.amountCol === -1 && /金额|amount/i.test(h)) colMap.amountCol = idx;
        if (colMap.incomeCol === -1 && /收|入账|进账|income/i.test(h)) colMap.incomeCol = idx;
        if (colMap.expenseCol === -1 && /支|出账|付款|消费|expense/i.test(h)) colMap.expenseCol = idx;
        if (colMap.noteCol === -1 && /备注|说明|摘要|交易|商户|类别|分类|note|desc/i.test(h)) colMap.noteCol = idx;
    });

    // 补充备注列
    if (colMap.noteCol === -1) {
        for (var j = 0; j < headers.length; j++) {
            if (j !== colMap.dateCol && j !== colMap.amountCol && j !== colMap.incomeCol && 
                j !== colMap.expenseCol && j !== colMap.typeCol) {
                colMap.noteCol = j;
                break;
            }
        }
    }

    var isSeparateMode = (colMap.incomeCol !== -1 || colMap.expenseCol !== -1);

    if (isSeparateMode) {
        parseExcelSeparateMode(cleanRows, headerIdx, colMap, sourceName);
    } else if (colMap.typeCol !== -1 && colMap.amountCol !== -1) {
        parseExcelTypeMode(cleanRows, headerIdx, colMap, sourceName);
    } else if (colMap.amountCol !== -1) {
        parseExcelSingleAmountMode(cleanRows, headerIdx, colMap, sourceName);
    } else {
        var amountGuess = findAmountColumn(cleanRows, headerIdx, headers, colMap);
        if (amountGuess !== -1) {
            colMap.amountCol = amountGuess;
            parseExcelSingleAmountMode(cleanRows, headerIdx, colMap, sourceName);
        } else {
            var csvText = rows.map(function(r) { return r.join(','); }).join('\n');
            parseTextContent(csvText, sourceName);
        }
    }
}

function findAmountColumn(rows, headerIdx, headers, colMap) {
    var bestCol = -1, bestScore = 0, dataStart = headerIdx + 1;
    for (var c = 0; c < headers.length; c++) {
        // 避免把日期/类型列识别成金额列
        if (c === colMap.dateCol || c === colMap.typeCol) continue;
        var numCount = 0;
        for (var r = dataStart; r < Math.min(dataStart + 50, rows.length); r++) {
            var val = String(rows[r] && rows[r][c] !== undefined ? rows[r][c] : '').trim();
            if (/^[+-]?\s*[\d,]+(?:\.\d{1,2})?$/.test(val) && parseFloat(val.replace(/[,~\s]/g, '')) > 0) {
                numCount++;
            }
        }
        if (numCount > bestScore) { bestScore = numCount; bestCol = c; }
    }
    return bestScore >= 2 ? bestCol : -1;
}

function parseExcelSeparateMode(rows, headerIdx, colMap, sourceName) {
    var results = [];
    var today = new Date().toISOString().slice(0, 10);
    for (var i = headerIdx + 1; i < rows.length; i++) {
        var row = rows[i];
        if (!row || row.length === 0) continue;

        var date = today;
        if (colMap.dateCol !== -1 && row[colMap.dateCol]) date = parseExcelDate(row[colMap.dateCol]);

        var note = '';
        if (colMap.noteCol !== -1 && row[colMap.noteCol]) note = String(row[colMap.noteCol]).trim();

        if (colMap.incomeCol !== -1 && row[colMap.incomeCol]) {
            var incomeVal = parseExcelAmount(row[colMap.incomeCol]);
            if (incomeVal > 0) {
                if (!note) note = 'OCR识别';
                results.push({ date: date, type: '收入', amount: incomeVal, note: note, source: sourceName });
            }
        }
        if (colMap.expenseCol !== -1 && row[colMap.expenseCol]) {
            var expenseVal = parseExcelAmount(row[colMap.expenseCol]);
            if (expenseVal > 0) {
                if (!note) note = 'OCR识别';
                results.push({ date: date, type: '支出', amount: expenseVal, note: note, source: sourceName });
            }
        }
        // 如果既能分列但收入列不存在时，回退金额列 = 支出
        if (colMap.incomeCol === -1 && colMap.expenseCol === -1 && colMap.amountCol !== -1 && row[colMap.amountCol]) {
            var amtVal = parseExcelAmount(row[colMap.amountCol]);
            if (amtVal > 0) {
                if (!note) note = 'OCR识别';
                results.push({ date: date, type: '支出', amount: amtVal, note: note, source: sourceName });
            }
        }
    }
    if (results.length === 0) {
        showToast('未能从Excel中解析到账单数据，请检查表格格式', 'error');
    } else {
        pendingBills = results;
        showPreview(results, window._previewUserId);
    }
}

function parseExcelTypeMode(rows, headerIdx, colMap, sourceName) {
    var results = [];
    var today = new Date().toISOString().slice(0, 10);
    for (var i = headerIdx + 1; i < rows.length; i++) {
        var row = rows[i];
        if (!row || row.length === 0) continue;

        var typeStr = String(row[colMap.typeCol] || '').trim();
        var amtStr = String(row[colMap.amountCol] || '').trim();
        var amtVal = parseExcelAmount(amtStr);
        if (amtVal <= 0) continue;

        var billType = '支出';
        var noteForInfer = (colMap.noteCol !== -1 && row[colMap.noteCol]) ? String(row[colMap.noteCol]) : '';
        if (/收|入|进|存|工资|退款/i.test(typeStr)) billType = '收入';
        else if (/支|出|付|消费|购买/i.test(typeStr)) billType = '支出';
        else if (/^\+/.test(amtStr)) billType = '收入';
        else if (/^\-/.test(amtStr)) billType = '支出';
        // 类型列为空时，根据备注关键词推断
        else if (/来自|收款|入账|退款|工资|奖金|红包|利息/i.test(noteForInfer)) billType = '收入';

        var date = today;
        if (colMap.dateCol !== -1 && row[colMap.dateCol]) date = parseExcelDate(row[colMap.dateCol]);

        var note = '';
        if (colMap.noteCol !== -1 && row[colMap.noteCol]) note = String(row[colMap.noteCol]).trim();
        if (!note) note = 'OCR识别';

        results.push({ date: date, type: billType, amount: amtVal, note: note, source: sourceName });
    }
    if (results.length === 0) showToast('未能从Excel中解析到账单数据', 'error');
    else { pendingBills = results; showPreview(results, window._previewUserId); }
}

function parseExcelSingleAmountMode(rows, headerIdx, colMap, sourceName) {
    var results = [];
    var today = new Date().toISOString().slice(0, 10);
    for (var i = headerIdx + 1; i < rows.length; i++) {
        var row = rows[i];
        if (!row || row.length === 0) continue;

        var amtStr = String(row[colMap.amountCol] || '').trim();
        if (/^(收入|支出|合计|总计)/.test(amtStr)) continue;

        var isNegative = /^\-/.test(amtStr);
        var isPositive = /^\+/.test(amtStr);
        var amtVal = parseExcelAmount(amtStr);
        if (amtVal <= 0) continue;

        var billType = isNegative ? '支出' : (isPositive ? '收入' : '支出');

        var date = today;
        if (colMap.dateCol !== -1 && row[colMap.dateCol]) date = parseExcelDate(row[colMap.dateCol]);

        var note = '';
        if (colMap.noteCol !== -1 && row[colMap.noteCol]) note = String(row[colMap.noteCol]).trim();
        if (!note) note = 'OCR识别';

        results.push({ date: date, type: billType, amount: amtVal, note: note, source: sourceName });
    }
    if (results.length === 0) showToast('未能从Excel中解析到账单数据', 'error');
    else { pendingBills = results; showPreview(results, window._previewUserId); }
}

function parseExcelAsSimple(rows, sourceName) {
    var textLines = [];
    for (var i = 0; i < rows.length; i++) {
        var line = rows[i].map(function(c) { return String(c).trim(); }).join(' ');
        if (line) textLines.push(line);
    }
    parseTextContent(textLines.join('\n'), sourceName);
}

function parseExcelAmount(val) {
    var s = String(val).trim().replace(/[~～]/g, '-').replace(/[\s,，]/g, '').replace(/[¥￥]/g, '');
    var m = s.match(/[-+]?\d+(?:\.\d{1,2})?/);
    return m ? Math.abs(parseFloat(m[0])) : 0;
}

function parseExcelDate(val) {
    var s = String(val).trim();
    // Excel序列号（5位数字）
    if (/^\d{4,5}$/.test(s)) {
        var serial = parseInt(s);
        if (serial > 30000) {
            var d = new Date((serial - 25569) * 86400 * 1000);
            return d.toISOString().slice(0, 10);
        }
    }
    // yyyy-mm-dd / yyyy/mm/dd / yyyy.mm.dd
    var m1 = s.match(/(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
    if (m1) return m1[1] + '-' + m1[2].padStart(2,'0') + '-' + m1[3].padStart(2,'0');
    // mm/dd/yyyy
    var m2 = s.match(/(\d{1,2})[\/](\d{1,2})[\/](\d{4})/);
    if (m2) return m2[3] + '-' + m2[1].padStart(2,'0') + '-' + m2[2].padStart(2,'0');
    return new Date().toISOString().slice(0, 10);
}

// ==================== 重复数据检测 ====================
// 去除 OCR 字间距：Tesseract / 云 OCR 常在中文与中文之间插入空格，这里只清理这类空白，
// 保留英文/数字/符号之间正常的空格（用于预览显示，不破坏原意）
function normalizeOcrNote(s) {
    if (s == null) return '';
    var t = String(s).replace(/\u3000/g, ' ');
    // 中文 + 空白 + 中文 → 去掉空白
    t = t.replace(/([\u4e00-\u9fa5])[ \t]+(?=[\u4e00-\u9fa5])/g, '$1');
    // 中文与中文标点之间的空白
    t = t.replace(/([\u4e00-\u9fa5])[ \t]+(?=[，。、；：！？（）【】《》])/g, '$1');
    t = t.replace(/([，。、；：！？（）【】《》])[ \t]+(?=[\u4e00-\u9fa5])/g, '$1');
    // 合并多余空格
    t = t.replace(/[ \t]{2,}/g, ' ').trim();
    return t;
}

// 比对用归一化：在 normalizeOcrNote 基础上再去掉所有空白与标点，避免因 OCR 标点差异漏判
function _dupNormText(s) {
    return normalizeOcrNote(s).replace(/[\s,，。.、;；:：\-—_·…()（）【】\[\]]+/g, '').trim();
}

// 日期归一化：2026/10/30、2026.10.30、2026年10月30日 → 2026-10-30
function _dupNormDate(s) {
    var t = String(s == null ? '' : s).trim();
    var m = t.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/);
    if (m) {
        return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
    }
    return t;
}

// 重复判定键：归一日期的 + 类型 + 金额（精确到分）
function _dupKey(b) {
    var amount = Math.round((Number(b && b.amount) || 0) * 100) / 100;
    return _dupNormDate(b && b.date) + '|' + String((b && b.type) || '').trim() + '|' + amount.toFixed(2);
}

function checkDuplicates(bills, userId) {
    // 判定标准：同一账单户 + 同一日期 + 同一类型 + 金额相同(精确到分)
    // 备注用于区分同名交易：日期+类型+金额都相同 → 疑似重复；备注也匹配 → 确认重复
    // 注意：userId 为空时无法比对已有数据，此时仍会做「本批次内部」去重
    // 跨账单户也会检测（只提示、不自动删）：导入前选错账单户时能立刻发现
    var uid = userId || '';

    // 预建已有数据索引（同 key 取第一条），当前账单户与其他账单户分开
    var ownMap = {};
    var otherMap = {};
    APP_DATA.bills.forEach(function(ex) {
        var k = _dupKey(ex);
        if (uid && ex.userId === uid) {
            if (!ownMap[k]) ownMap[k] = ex;
        } else if (!otherMap[k]) {
            otherMap[k] = ex;
        }
    });

    // 本批次内部去重：同一 key 第二次出现即视为重复（防止同一张截图被重复解析）
    var batchSeen = {};

    return bills.map(function(bill) {
        var key = _dupKey(bill);
        var dup = ownMap[key] || null;
        var crossDup = dup ? null : (otherMap[key] || null);
        var inBatch = null;
        if (!dup && !crossDup) {
            if (batchSeen[key]) inBatch = batchSeen[key];
            else batchSeen[key] = bill;
        }
        var ref = dup || crossDup || inBatch;
        var noteMatch = false;
        if (ref) {
            var n1 = _dupNormText(ref.note);
            var n2 = _dupNormText(bill.note);
            // 一方为空、完全相同、或一方包含另一方都算备注匹配
            if (!n1 || !n2 || n1 === n2 || n1.indexOf(n2) >= 0 || n2.indexOf(n1) >= 0) {
                noteMatch = true;
            }
        }
        var matchedUser = null;
        if (ref && ref.userId) {
            matchedUser = APP_DATA.billUsers.find(function(u) { return u.id === ref.userId; }) || null;
        }
        // 账单户名：① 账户存在 → 名称；② 账户已被删除 → 明确提示；③ 批次内重复（没带账户）→ 用本批次账户
        var matchedUserName = '';
        if (matchedUser) {
            matchedUserName = matchedUser.name;
        } else if (ref && ref.userId) {
            matchedUserName = '(账户已删除)';
        } else if (ref) {
            matchedUserName = uid ? (_billUserName(uid) || '(未选账户)') : '(未选账户)';
        }
        return {
            isDuplicate: !!ref,
            noteMatch: noteMatch,
            inBatch: !!inBatch,
            crossUser: !!crossDup,     // 重复记录在「其他账单户」里 → 很可能选错了账单户
            matchedId: ref ? ref.id : null,
            matchedNote: ref ? (ref.note || '') : '',
            matchedDate: ref ? (ref.date || '') : '',
            matchedType: ref ? (ref.type || '') : '',
            matchedAmount: ref ? (ref.amount || 0) : 0,
            matchedUserId: ref ? (ref.userId || '') : '',
            matchedUserName: matchedUserName
        };
    });
}

// 支持「一条账单一个账单户」的重复检测：按账单户分组，各组内部检测后按原顺序合并
// （核对界面里可以给单条/某张图改账户号，重复检测要跟着账户走）
function _checkDuplicatesMixed(bills, userId) {
    if (!bills || !bills.length) return [];
    var needGroup = false;
    for (var i = 0; i < bills.length; i++) {
        if (bills[i] && bills[i].userId && bills[i].userId !== (userId || '')) { needGroup = true; break; }
    }
    if (!needGroup) return checkDuplicates(bills, userId);

    var groups = {}, order = [];
    bills.forEach(function (b, idx) {
        var uid = (b && b.userId) || userId || '';
        if (!groups[uid]) { groups[uid] = []; order.push(uid); }
        groups[uid].push({ b: b, i: idx });
    });
    var res = new Array(bills.length);
    order.forEach(function (uid) {
        var g = groups[uid];
        var sub = g.map(function (x) { return x.b; });
        var dr = checkDuplicates(sub, uid);
        g.forEach(function (x, k) { res[x.i] = dr[k]; });
    });
    return res;
}

// 账单户名称
function _billUserName(uid) {
    if (!uid) return '';
    var u = APP_DATA.billUsers.find(function(x) { return x.id === uid; });
    return u ? u.name : '未知账单户';
}

// 重复标记（备注列里的小标签）
// 注意：确认重复(备注匹配)和疑似重复都要能点开「重复记录对比」弹窗
function _dupBadgeHtml(idx, dr) {
    if (!dr || !dr.isDuplicate) return '';
    var crossTip = dr.crossUser
        ? '；这笔在其他账单户【' + (dr.matchedUserName || '未知账户') + '】下已存在，可能选错了账单户'
        : '';
    var crossMark = dr.crossUser ? '·他户' : '';
    if (dr.noteMatch) {
        return ' <span class="dup-icon" title="与已有记录重复（备注匹配）：' + escapeHtml(dr.matchedNote || '无备注') + crossTip + '｜点击查看对比详情" onclick="event.stopPropagation();showDupCompare(' + idx + ');" style="cursor:pointer;">⚠️重复' + crossMark + '</span>';
    }
    return ' <span class="dup-icon-suspect" title="点击查看对比详情' + crossTip + '" onclick="event.stopPropagation();showDupCompare(' + idx + ');" style="cursor:pointer;">⚠️疑似' + crossMark + '</span>';
}

// 重复警告栏统一渲染：包含「在其他账单户下已存在」的提示与一键改选账单户入口
function renderDupWarningBar() {
    var results = window._dupResults || [];
    var dupBar = document.getElementById('dupWarningBar');
    var dupWarnText = document.getElementById('dupWarningText');
    var removeDupBtn = document.getElementById('removeDupBtn');
    if (!dupBar) return;

    var dupCount = results.filter(function(d) { return d.isDuplicate; }).length;
    if (dupCount <= 0) {
        dupBar.style.display = 'none';
        return;
    }

    var exactDupCount = results.filter(function(d) { return d.isDuplicate && d.noteMatch; }).length;
    var suspectDupCount = dupCount - exactDupCount;
    var crossResults = results.filter(function(d) { return d.isDuplicate && d.crossUser && d.matchedUserId; });

    var warnParts = [];
    if (exactDupCount > 0) warnParts.push('确认重复 <strong>' + exactDupCount + '</strong> 条');
    if (suspectDupCount > 0) warnParts.push('疑似重复 <strong>' + suspectDupCount + '</strong> 条');

    var html = '检测到 <strong id="dupCountBadge">' + dupCount + '</strong> 条与已有数据重复的记录'
        + (warnParts.length ? '（' + warnParts.join('，') + '）' : '');

    if (crossResults.length) {
        var byUser = {}, nameMap = {};
        crossResults.forEach(function(d) {
            byUser[d.matchedUserId] = (byUser[d.matchedUserId] || 0) + 1;
            nameMap[d.matchedUserId] = d.matchedUserName || '未知账单户';
        });
        var idList = Object.keys(nameMap);
        var desc = idList.map(function(id) {
            return '【' + escapeHtml(nameMap[id]) + '】' + byUser[id] + ' 条';
        }).join('、');
        html += '<div style="margin-top:4px;font-size:12px;color:#b45309;">'
            + '其中 <strong>' + crossResults.length + '</strong> 条在其他账单户下已存在：' + desc
            + '，是不是选错账单户了？</div>';
        if (idList.length === 1) {
            html += '<div style="margin-top:6px;"><button onclick="switchImportUser(\'' + idList[0] + '\')" '
                + 'style="padding:4px 10px;border:1px solid #d97706;background:#fff7ed;color:#b45309;border-radius:6px;font-size:12px;cursor:pointer;">'
                + '改用【' + escapeHtml(nameMap[idList[0]]) + '】账单户导入</button></div>';
        }
    }

    // 操作指引：确认重复也能改判为「不是重复」（同一客户同一天两笔同额款项是正常的）
    html += '<div style="margin-top:4px;font-size:12px;color:#64748b;">'
        + '点行内的 <b>⚠️重复</b> / <b>⚠️疑似</b> 标签可查看对比，并可选择「不是重复」——'
        + '同一客户同一天付了两笔相同金额的款项属于正常情况，选「不是重复」两笔都会导入。</div>';

    if (dupWarnText) dupWarnText.innerHTML = html;
    dupBar.style.display = 'flex';
    if (removeDupBtn) removeDupBtn.style.display = '';
}

// 预览阶段：一键把导入目标改成「重复记录所在的那个账单户」
function switchImportUser(uid) {
    if (!uid || !window._previewBills) return;
    var sel = document.getElementById('importUser');
    if (sel) sel.value = uid;
    window._previewUserId = uid;
    window._dupOverrides = {};
    _stopImportUserBlink();
    recheckDuplicates();
    showToast('已切换为【' + _billUserName(uid) + '】账单户，请确认重复提示', 'info');
}

// ==================== 预览与确认导入 ====================
function showPreview(bills, userId) {
    // === 批量识别模式：把结果交给批量收集器，不在此渲染预览表 ===
    if (window._ocrBatchMode) {
        if (window._ocrBatchSink) window._ocrBatchSink(bills, window._ocrLastText);
        return;
    }
    // 单图识别：把原图挂到这批账单上，供「逐张核对」左栏显示原始截图
    // 只补空缺字段，绝不覆盖已有分组信息（否则会把批量识别的多张图塌成一张）
    if (!window._ocrBatchMode && Array.isArray(bills)) {
        var _pv = window._pendingImgForPreview || window._singleImgCache || null;
        if (_pv && _pv.key) {
            var _pvImg = _pv.img || ((window._singleImgCache && window._singleImgCache.key === _pv.key) ? window._singleImgCache.img : '');
            if (_pvImg) window._singleImgCache = { key: _pv.key, img: _pvImg };
            bills.forEach(function(b) {
                if (!b) return;
                if (!b._batchImgKey) b._batchImgKey = _pv.key;
                if (!b._srcImg && _pvImg) b._srcImg = _pvImg;
                if (!b._srcText) b._srcText = window._ocrLastText || '';
            });
        }
    }
    // 自动去除 OCR 字间距（中文与中文之间的空格）
    if (Array.isArray(bills)) {
        bills.forEach(function(b) {
            if (b && typeof b.note === 'string') b.note = normalizeOcrNote(b.note);
        });
    }
    // userId 未传时回退到下拉框当前值，避免用空 userId 比对导致重复检测全部失效
    if (!userId) {
        var _sel = document.getElementById('importUser');
        if (_sel && _sel.value) userId = _sel.value;
    }
    window._previewBills = bills;
    window._previewUserId = userId;

    // 未选账单户时：下拉框持续闪烁提醒，选好即停
    if (!userId) { _blinkImportUser(); } else { _stopImportUserBlink(); }

    // 检测重复
    var dupResults = _checkDuplicatesMixed(bills, userId);
    // 应用用户手动判定（确认重复 / 不是重复），避免重新渲染时把用户的判定冲掉
    if (window._dupOverrides) {
        Object.keys(window._dupOverrides).forEach(function(k) {
            var i = parseInt(k, 10);
            if (!dupResults[i]) return;
            if (window._dupOverrides[k] === 'confirm') {
                dupResults[i].isDuplicate = true;
                dupResults[i].noteMatch = true;
            } else if (window._dupOverrides[k] === 'dismiss') {
                dupResults[i].isDuplicate = false;
                dupResults[i].noteMatch = false;
            }
        });
    }
    window._dupResults = dupResults;
    var dupCount = dupResults.filter(function(d) { return d.isDuplicate; }).length;
    var exactDupCount = dupResults.filter(function(d) { return d.isDuplicate && d.noteMatch; }).length;
    var suspectDupCount = dupCount - exactDupCount;
    
    document.getElementById('previewCount').textContent = bills.length;
    document.getElementById('previewArea').style.display = 'block';
    
    // 更新OCR引擎徽章（提取为独立函数供多处调用）
    updateOCREngineBadge();
    
    // 显示/隐藏重复警告
    // 注意：写 dupWarnText.innerHTML 会销毁里面的 #dupCountBadge，
    // 所以必须连同 id 一起重建，否则下一次调用 showPreview 时取到 null 而报错中断渲染。
    renderDupWarningBar();

    var tbody = document.getElementById('previewTbody');
    var html = '';

    // 学习修正信息
    var corrInfo = window._ocrCorrectionInfo;
    var hasLearning = corrInfo && corrInfo.applied;

    bills.forEach(function(b, idx) {
        var dr = dupResults[idx];
        var isDup = dr && dr.isDuplicate;
        var isExactDup = dr && dr.noteMatch; // 备注也匹配 = 确认重复
        var dupClass = isDup ? (isExactDup ? ' dup-row' : ' dup-suspect-row') : '';
        var dupIcon = _dupBadgeHtml(idx, dr);
        // 学习修正标识（按字段显示在对应列）
        var learnFields = b._learnFields || [];
        var dateBadge = learnFields.indexOf('日期') !== -1 ? ' <span class="learn-badge" title="学习引擎自动修正：日期">✨</span>' : '';
        var amountBadge = learnFields.indexOf('金额') !== -1 ? ' <span class="learn-badge" title="学习引擎自动修正：金额">✨</span>' : '';
        var noteBadge = learnFields.indexOf('备注') !== -1 ? ' <span class="learn-badge" title="学习引擎自动修正：' + escapeHtml(b._learnField || '备注') + '">✨已修正</span>' : '';
        var amountClass = b.type === '收入' ? 'amount-income' : (b.type === '结余' ? 'amount-balance' : 'amount-expense');
        // 金额正负号：支出显示 "-"，收入显示 "+"，结余不带符号
        var amountSign = b.type === '收入' ? '+' : (b.type === '结余' ? '' : '-');
        // 金额统一保留两位小数，并且与正负号拼成一个整体显示（符号与数字零间距）
        var amountText = _formatAmount(b.amount);
        html += '<tr class="' + dupClass + '">' +
            (window._batchDateMode ? '<td style="text-align:center;"><input type="checkbox" class="batch-date-check" data-idx="' + idx + '"></td>' : '') +
            '<td><input type="date" class="preview-date-input" value="' + b.date + '" data-idx="' + idx + '" onchange="updatePreviewDate(' + idx + ', this.value);recheckDuplicates();" onkeydown="handlePreviewDateKeydown(event, this, ' + idx + ');">' + dateBadge + '</td>' +
            '<td><select class="preview-type-select" onchange="updatePreviewType(' + idx + ', this.value);recheckDuplicates();" onkeydown="handlePreviewTypeKeydown(event, this, ' + idx + ');">' +
            '<option value="支出"' + (b.type === '支出' ? ' selected' : '') + '>支出</option>' +
            '<option value="收入"' + (b.type === '收入' ? ' selected' : '') + '>收入</option>' +
            '<option value="结余"' + (b.type === '结余' ? ' selected' : '') + '>结余</option>' +
            '</select></td>' +
            '<td class="amount-cell ' + amountClass + '"><input type="text" inputmode="decimal" class="preview-amount-input" value="' + amountSign + amountText + '" data-idx="' + idx + '" data-orig="' + amountText + '" onchange="updatePreviewAmount(' + idx + ', this.value);recheckDuplicates();" onblur="handleAmountBlur(this, ' + idx + ');" onkeydown="handleAmountKeydown(event, this, ' + idx + ');">' + amountBadge + '</td>' +
            '<td><input type="text" class="preview-note-input" value="' + (b.note || '') + '" data-idx="' + idx + '" onchange="updatePreviewNote(' + idx + ', this.value);recheckDuplicates();" onkeydown="handlePreviewNoteKeydown(event, this, ' + idx + ');">' + noteBadge + dupIcon + '</td>' +
            '<td style="white-space:nowrap;">' +
            '<button onclick="movePreviewRow(' + idx + ',-1)" title="上移" style="background:none;border:none;cursor:pointer;font-size:15px;padding:2px 5px;color:#888;border-radius:4px;">↑</button>' +
            '<button onclick="movePreviewRow(' + idx + ',1)" title="下移" style="background:none;border:none;cursor:pointer;font-size:15px;padding:2px 5px;color:#888;border-radius:4px;">↓</button>' +
            '<button class="btn-learn-save" onclick="saveAsLearningRule(' + idx + ', this)" title="记住此次修正，下次同款截屏自动识别">📘</button>' +
            '<button class="btn-del-row" onclick="deletePreviewRow(' + idx + ')" title="删除此行" style="background:none;border:none;cursor:pointer;font-size:18px;padding:4px 8px;color:#999;border-radius:4px;">&times;</button></td>' +
            '</tr>';
    });
    tbody.innerHTML = html;

    // 学习修正信息栏
    updateLearnInfoBar(hasLearning);

    // 没选账单户 → 不允许导入（按钮置灰，选好账单户后自动解禁）
    document.getElementById('confirmImportBtn').disabled = !userId;
    updateReviewBtn();
}

// 更新学习修正信息栏
function updateLearnInfoBar(hasCorrection) {
    var learnBar = document.getElementById('learnInfoBar');
    if (!learnBar) return;
    var corrInfo = window._ocrCorrectionInfo;
    if (hasCorrection && corrInfo && corrInfo.match) {
        var pct = (corrInfo.match.similarity * 100).toFixed(0);
        learnBar.style.display = 'flex';
        learnBar.innerHTML = '<span class="learn-info-icon">✨</span>' +
            '<span>学习引擎已自动修正 <strong>' + corrInfo.correctionCount + '</strong> 个字段</span>' +
            '<span class="learn-match-pct">匹配度 ' + pct + '%</span>';
    } else {
        learnBar.style.display = 'none';
    }
}

// 保存当前行为学习规则
function saveAsLearningRule(idx, btnEl) {
    if (!window._previewBills || !window._previewBills[idx]) return;
    var bill = window._previewBills[idx];
    var ocrText = window._ocrLastText || '';
    if (!ocrText) {
        showToast('无可用的OCR原文，请重新识别后再存为模板', 'error');
        return;
    }

    var btn = btnEl || (window.event && window.event.target);
    if (btn) { btn.textContent = '⏳'; btn.disabled = true; }

    // 获取当前使用的截图解析器类型
    var currentType = window._ocrCurrentScreenshotType || null;
    console.log('[学习引擎] 保存规则 -- 截图类型:', currentType, '| 字段:', JSON.stringify({amount:bill.amount,date:bill.date,note:bill.note}), '| 指纹长度:', ocrText.length, '字');

    _OCR_LEARN.addRule(ocrText, bill, currentType).then(function() {
        showToast('已保存学习规则 ✓ 下次同款截屏将自动修正（解析器：' + (currentType ? getScreenshotTypeLabel(currentType) : '未知') + '）', 'success');
        if (btn) { btn.textContent = '✅'; btn.disabled = false; }
        refreshLearningPanel();
    }).catch(function() {
        showToast('保存失败，请重试', 'error');
        if (btn) { btn.textContent = '📘'; btn.disabled = false; }
    });
}

// 刷新学习规则管理面板
function refreshLearningPanel() {
    var container = document.getElementById('learnRulesContainer');
    if (!container) return;
    _OCR_LEARN.getRules().then(function(rules) {
        if (!rules || rules.length === 0) {
            container.innerHTML = '<div style="color:#999;text-align:center;padding:20px 0;font-size:13px;">还没有学习规则<br>上传截屏识别后，点击 📘 按钮保存修正</div>';
            updateLearnRuleCount(0);
            return;
        }
        var html = '';
        rules.forEach(function(r) {
            var fpStr = (r.fingerprint || []).slice(0, 4).join('、');
            var createdDate = new Date(r.createdAt).toLocaleDateString('zh-CN');
            var lastUsed = r.lastUsed ? new Date(r.lastUsed).toLocaleDateString('zh-CN') : '-';
            var corrSummary = [];
            if (r.corrections.note) corrSummary.push('备注→' + r.corrections.note.substring(0, 12));
            if (r.corrections.type) corrSummary.push('类型→' + r.corrections.type);
            if (r.corrections.amount != null && r.corrections.amount !== '') corrSummary.push('金额→' + r.corrections.amount);
            if (r.corrections.date) corrSummary.push('日期→' + r.corrections.date);
            var typeLabel = r.screenshotType ? getScreenshotTypeLabel(r.screenshotType) : '自动检测';
            html += '<div class="learn-rule-item">' +
                '<div class="learn-rule-header">' +
                '<span class="learn-rule-fp" title="关键词指纹">🔑 ' + escapeHtml(fpStr || '(空)') + '</span>' +
                '<span class="learn-rule-count">使用 ' + (r.useCount || 0) + ' 次</span>' +
                '<button class="btn-learn-del" onclick="deleteLearningRule(\'' + r.id + '\')" title="删除此规则">✕</button>' +
                '</div>' +
                '<div class="learn-rule-body">' +
                '<span class="learn-rule-correction">修正：' + escapeHtml(corrSummary.join('、') || '无') + '</span>' +
                '<span class="learn-rule-type" title="下次识别将直接使用此解析器">📋 解析器：' + escapeHtml(typeLabel) + '</span>' +
                '<span class="learn-rule-date">创建：' + createdDate + ' | 最近：' + lastUsed + '</span>' +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
        updateLearnRuleCount(rules.length);
    });
}

// 删除学习规则
function deleteLearningRule(ruleId) {
    if (!confirm('确定删除这条学习规则吗？')) return;
    _OCR_LEARN.deleteRule(ruleId).then(function() {
        showToast('规则已删除', 'success');
        refreshLearningPanel();
    }).catch(function() {
        showToast('删除失败', 'error');
    });
}

// 更新规则计数
function updateLearnRuleCount(count) {
    var el = document.getElementById('learnRuleCount');
    if (el) el.textContent = count;
}

// 截图类型key → 中文标签
function getScreenshotTypeLabel(type) {
    var map = {
        'wechatBill': '微信账单列表',
        'alipayBill': '支付宝账单列表',
        'bankStatement': '银行流水',
        'wechatTransfer': '微信转账',
        'singlePayment': '单笔支付/收款',
        'customerPayment': '客户付款截图',
        'generic': '通用格式'
    };
    return map[type] || type || '未知';
}

// 页面初始化时加载学习规则计数
function initLearningPanel() {
    _OCR_LEARN.getRuleCount().then(function(count) {
        updateLearnRuleCount(count);
    });
    refreshLearningPanel();
}

function recheckDuplicates() {
    if (!window._previewBills || !window._previewUserId) return;
    var results = _checkDuplicatesMixed(window._previewBills, window._previewUserId);
    window._dupResults = results;
    
    // 应用用户手动判定覆盖（重新计算时不覆盖用户决定）
    if (window._dupOverrides) {
        Object.keys(window._dupOverrides).forEach(function(k) {
            var idx = parseInt(k);
            if (window._dupOverrides[k] === 'confirm' && results[idx]) {
                results[idx].noteMatch = true;
                results[idx].isDuplicate = true;
            } else if (window._dupOverrides[k] === 'dismiss' && results[idx]) {
                results[idx].isDuplicate = false;
                results[idx].noteMatch = false;
            }
        });
    }
    var dupCount = results.filter(function(d) { return d.isDuplicate; }).length;
    var exactDupCount = results.filter(function(d) { return d.isDuplicate && d.noteMatch; }).length;
    var suspectDupCount = dupCount - exactDupCount;
    
    // 更新行样式和图标
    var rows = document.querySelectorAll('#previewTbody tr');
    rows.forEach(function(row, idx) {
        var dr = results[idx];
        var isDup = dr && dr.isDuplicate;
        var isExactDup = dr && dr.noteMatch;
        
        row.classList.remove('dup-row', 'dup-suspect-row');
        if (isDup) {
            row.classList.add(isExactDup ? 'dup-row' : 'dup-suspect-row');
        }
        
        // 更新重复图标
        var noteCell = row.querySelector('td:nth-child(4)');
        if (noteCell) {
            var allIcons = noteCell.querySelectorAll('.dup-icon, .dup-icon-suspect');
            allIcons.forEach(function(icon) { icon.remove(); });
            
            if (isDup) {
                noteCell.querySelector('input').insertAdjacentHTML('afterend', _dupBadgeHtml(idx, dr));
            }
        }
    });
    
    renderDupWarningBar();
}

// 初始化用户手动判定覆盖
window._dupOverrides = {};

// 显示重复记录对比弹窗
function showDupCompare(idx) {
    if (!window._previewBills || !window._dupResults) return;
    var bill = window._previewBills[idx];
    var dr = window._dupResults[idx];
    if (!bill || !dr || !dr.isDuplicate) return;
    
    // 移除旧弹窗
    var old = document.getElementById('dupCompareModal');
    if (old) old.remove();
    
    var modal = document.createElement('div');
    modal.id = 'dupCompareModal';
    modal.className = 'dup-compare-modal';
    modal.onclick = function(e) { if (e.target === modal) closeDupCompare(); };
    
    var typeLabel = function(t) { return t === '收入' ? '收入' : (t === '结余' ? '结余' : '支出'); };
    
    modal.innerHTML = 
        '<div class="dup-compare-card">' +
            '<div class="dup-compare-header">' +
                '<span>📋 重复记录对比</span>' +
                '<button class="dup-compare-close" onclick="closeDupCompare()">&times;</button>' +
            '</div>' +
            '<table class="dup-compare-table">' +
                '<thead><tr><th>字段</th><th class="dup-col-existing">已有记录</th><th class="dup-col-current">当前导入</th></tr></thead>' +
                '<tbody>' +
                    '<tr><td>账单户</td><td class="dup-col-existing">' + escapeHtml(dr.matchedUserName || '(未知)') + '</td><td class="dup-col-current">' + escapeHtml(_billUserName(bill.userId || window._previewUserId) || '(未选)') + '</td></tr>' +
                    '<tr><td>日期</td><td class="dup-col-existing">' + escapeHtml(dr.matchedDate) + '</td><td class="dup-col-current">' + escapeHtml(bill.date) + '</td></tr>' +
                    '<tr><td>类型</td><td class="dup-col-existing">' + typeLabel(dr.matchedType) + '</td><td class="dup-col-current">' + typeLabel(bill.type) + '</td></tr>' +
                    '<tr><td>金额</td><td class="dup-col-existing dup-amount">¥' + dr.matchedAmount + '</td><td class="dup-col-current dup-amount">¥' + bill.amount + '</td></tr>' +
                    '<tr><td>备注</td><td class="dup-col-existing dup-note">' + escapeHtml(dr.matchedNote || '(无)') + '</td><td class="dup-col-current dup-note">' + escapeHtml(bill.note || '(无)') + '</td></tr>' +
                '</tbody>' +
            '</table>' +
            '<div class="dup-compare-actions">' +
                (dr.crossUser && dr.matchedUserId && APP_DATA.billUsers.some(function(u) { return u.id === dr.matchedUserId; })
                    ? '<button class="dup-compare-btn btn-confirm" onclick="closeDupCompare();switchImportUser(\'' + dr.matchedUserId + '\')">🔁 改用【' + escapeHtml(dr.matchedUserName || '该') + '】账单户导入</button>'
                    : '') +
                '<button class="dup-compare-btn btn-confirm" onclick="resolveDupResult(' + idx + ', \'confirm\')" title="这两笔是同一条，导入时会自动跳过">✅ 确认重复（跳过这条）</button>' +
                '<button class="dup-compare-btn btn-dismiss" onclick="resolveDupResult(' + idx + ', \'dismiss\')" title="这两笔都是真实存在的（如同一客户同一天付了两笔同额款项），两笔都会导入">❌ 不是重复（两笔都保留）</button>' +
                '<button class="dup-compare-btn btn-cancel" onclick="closeDupCompare()">关闭</button>' +
            '</div>' +
            '<div class="dup-compare-tip">同一个客户同一天付了两笔相同金额的款项是正常的，' +
            '只要两笔都真实存在，就选「不是重复」，两笔都会导入。</div>' +
        '</div>';
    
    document.body.appendChild(modal);
}

// 关闭对比弹窗
function closeDupCompare() {
    var modal = document.getElementById('dupCompareModal');
    if (modal) modal.remove();
}

// 处理用户对疑似重复的判定
function resolveDupResult(idx, action) {
    if (!window._dupResults) return;
    var dr = window._dupResults[idx];
    if (!dr) return;
    
    if (action === 'confirm') {
        // 确认重复：标记为确认重复，合并备注到已有记录
        dr.noteMatch = true;
        window._dupOverrides[idx] = 'confirm';
        // 把导入账单的备注合并到已有记录的备注中（追加，避免丢失信息）
        if (dr.matchedId && window._previewBills && window._previewBills[idx]) {
            var newNote = window._previewBills[idx].note || '';
            var oldNote = dr.matchedNote || '';
            if (newNote && oldNote && oldNote.indexOf(newNote) < 0) {
                // 更新APP_DATA中已有账单的备注
                var existingBill = APP_DATA.bills.find(function(b) { return b.id === dr.matchedId; });
                if (existingBill) {
                    existingBill.note = oldNote + ', ' + newNote;
                    dr.matchedNote = existingBill.note;
                    saveData();
                }
            }
        }
    } else if (action === 'dismiss') {
        // 不是重复：清除重复标记
        dr.isDuplicate = false;
        dr.noteMatch = false;
        window._dupOverrides[idx] = 'dismiss';
    }
    
    closeDupCompare();
    
    // 更新当前行的样式和图标
    updateDupRowUI(idx);
    updateDupWarningBar();
}

// 更新单行重复UI（不重新计算）
function updateDupRowUI(idx) {
    var rows = document.querySelectorAll('#previewTbody tr');
    if (!rows[idx]) return;
    var row = rows[idx];
    var dr = window._dupResults && window._dupResults[idx];
    if (!dr) return;
    
    var isDup = dr.isDuplicate;
    var isExactDup = dr.noteMatch;
    
    row.classList.remove('dup-row', 'dup-suspect-row');
    if (isDup) {
        row.classList.add(isExactDup ? 'dup-row' : 'dup-suspect-row');
    }
    
    var noteCell = row.querySelector('td:nth-child(4)');
    if (noteCell) {
        var allIcons = noteCell.querySelectorAll('.dup-icon, .dup-icon-suspect');
        allIcons.forEach(function(icon) { icon.remove(); });
        
        if (isDup) {
            noteCell.querySelector('input').insertAdjacentHTML('afterend', _dupBadgeHtml(idx, dr));
        }
    }
}

// 更新警告栏统计
function updateDupWarningBar() {
    if (!window._dupResults) return;
    renderDupWarningBar();
}

function removeDuplicates() {
    if (!window._previewBills || !window._dupResults) return;
    var newBills = [];
    window._previewBills.forEach(function(b, idx) {
        if (!window._dupResults[idx] || !window._dupResults[idx].isDuplicate) {
            newBills.push(b);
        }
    });
    if (newBills.length === 0) {
        showToast('所有行均为重复数据，已全部移除', 'info');
        document.getElementById('previewArea').style.display = 'none';
        document.getElementById('confirmImportBtn').disabled = true;
        window._previewBills = [];
        window._dupResults = [];
        return;
    }
    var removedCount = window._previewBills.length - newBills.length;
    window._previewBills = newBills;
    showPreview(newBills, window._previewUserId);
    showToast('已移除 ' + removedCount + ' 条重复数据', 'success');
}

function escapeHtml(str) {
    var div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

// 属性值转义：比 escapeHtml 多处理引号，避免备注里的 " 撑破 value=""
function _escAttr(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function updatePreviewDate(idx, val) {
    if (window._previewBills && window._previewBills[idx]) {
        window._previewBills[idx].date = val;
    }
}

function updatePreviewNote(idx, val) {
    if (window._previewBills && window._previewBills[idx]) {
        window._previewBills[idx].note = val;
    }
}

// 金额显示格式：统一保留两位小数（270 → 270.00，16.8 → 16.80）
function _formatAmount(v) {
    if (v === null || v === undefined || v === '') return '';
    var n = parseFloat(String(v).replace(/[^0-9.]/g, ''));
    if (!isFinite(n)) return String(v);
    return n.toFixed(2);
}

// 金额正负号：支出 "-"，收入 "+"，结余不带符号
function _amountSignOf(type) {
    return type === '收入' ? '+' : (type === '结余' ? '' : '-');
}

// 去掉输入框显示值开头的正负号（金额本身始终按绝对值保存）
function _stripAmountSign(v) {
    return String(v == null ? '' : v).replace(/^[+\-\u2212\s]+/, '');
}

// 按当前行的类型给金额输入框补上正负号（值写进输入框内，符号与数字天然紧贴）
function _applyAmountSignToInput(input, idx) {
    if (!input) return;
    var bill = window._previewBills && window._previewBills[idx];
    var type = bill ? bill.type : '支出';
    var raw = _stripAmountSign(input.value).trim();
    if (raw === '' || raw === '=' || !/[0-9]/.test(raw)) {
        raw = (bill && bill.amount !== undefined && bill.amount !== null) ? String(bill.amount) : '';
        if (raw === '') return;
    }
    // 统一两位小数
    raw = _formatAmount(raw) || raw;
    input.value = _amountSignOf(type) + raw;
    input.setAttribute('data-orig', raw);
}

function updatePreviewAmount(idx, val) {
    // 输入框里带正负号（如 "-787.50"），解析前先去掉
    var strVal = _stripAmountSign(val).trim();
    // 支持内联计算表达式：=125-114 自动计算结果
    if (strVal.startsWith('=') && strVal.length > 1) {
        strVal = evalAmountExpr(strVal.substring(1));
    }
    var amt = parseFloat(strVal);
    if (!isNaN(amt) && amt >= 0 && window._previewBills && window._previewBills[idx]) {
        window._previewBills[idx].amount = amt;
    }
}

// 安全计算金额表达式
function evalAmountExpr(expr) {
    if (!/^[0-9+\-*/.() ]+$/.test(expr)) return expr;
    try {
        var result = eval(expr);
        if (typeof result === 'number' && isFinite(result)) {
            return String(Math.round(result * 100) / 100);
        }
    } catch(e) {}
    return expr;
}

// 金额输入框键盘事件：Enter 触发 = 表达式计算
function handleAmountKeydown(e, input, idx) {
    if (e.key === 'Enter') {
        e.preventDefault();
        var val = _stripAmountSign(input.value).trim();
        if (val.startsWith('=') && val.length > 1) {
            var expr = val.substring(1);
            if (/^[0-9+\-*/.() ]+$/.test(expr)) {
                try {
                    var result = eval(expr);
                    if (typeof result === 'number' && isFinite(result)) {
                        result = Math.round(result * 100) / 100;
                        input.value = result;
                        input.setAttribute('data-orig', result);
                        updatePreviewAmount(idx, result);
                        _applyAmountSignToInput(input, idx);
                        if (typeof recheckDuplicates === 'function') recheckDuplicates();
                        return;
                    }
                } catch(ex) {}
            }
        }
        // 非表达式或计算失败，按普通金额处理
        input.setAttribute('data-orig', input.value);
        updatePreviewAmount(idx, input.value);
        _applyAmountSignToInput(input, idx);
        if (typeof recheckDuplicates === 'function') recheckDuplicates();
    }
}

// 日期输入框回车确认
function handlePreviewDateKeydown(e, input, idx) {
    if (e.key === 'Enter') {
        e.preventDefault();
        var val = (input.value || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
            showToast('日期还不完整，请选择完整日期后再回车', 'warning');
            return;
        }
        updatePreviewDate(idx, val);
        if (typeof recheckDuplicates === 'function') recheckDuplicates();
        input.blur();
        showToast('日期已更新：' + val, 'success');
    }
}

// 类型下拉框回车确认（select 可选项用 Enter 确认）
function handlePreviewTypeKeydown(e, sel, idx) {
    if (e.key === 'Enter') {
        e.preventDefault();
        updatePreviewType(idx, sel.value);
        if (typeof recheckDuplicates === 'function') recheckDuplicates();
    }
}

// 备注输入框回车确认（失焦前锁定当前编辑值）
function handlePreviewNoteKeydown(e, input, idx) {
    if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
        updatePreviewNote(idx, input.value);
        if (typeof recheckDuplicates === 'function') recheckDuplicates();
    }
}

// 金额输入框失去焦点：= 表达式无效时回退到原值
function _handleAmountBlurCore(input, idx) {
    var val = String(input.value).trim();
    if (val === '=' || val === '') {
        // 空了或只有=号，回退到原始值
        var orig = input.getAttribute('data-orig');
        if (orig !== null && orig !== '') {
            input.value = orig;
        }
        return;
    }
    if (val.startsWith('=')) {
        if (val.length === 1) {
            // 只有=号
            var orig = input.getAttribute('data-orig') || (window._previewBills && window._previewBills[idx] ? window._previewBills[idx].amount : '');
            input.value = orig;
            return;
        }
        var expr = val.substring(1);
        // 检查是否为有效表达式（至少包含运算符和操作数）
        if (!/[0-9]/.test(expr) || !/[-+*/]/.test(expr)) {
            // 不是有效表达式，回退
            var orig = input.getAttribute('data-orig') || (window._previewBills && window._previewBills[idx] ? window._previewBills[idx].amount : '');
            input.value = orig;
            return;
        }
        if (/^[0-9+\-*/.() ]+$/.test(expr)) {
            try {
                var result = eval(expr);
                if (typeof result === 'number' && isFinite(result) && result >= 0) {
                    result = Math.round(result * 100) / 100;
                    input.value = result;
                    input.setAttribute('data-orig', result);
                    updatePreviewAmount(idx, result);
                    if (typeof recheckDuplicates === 'function') recheckDuplicates();
                    return;
                }
            } catch(ex) {}
        }
        // 表达式无效，回退
        var orig = input.getAttribute('data-orig') || (window._previewBills && window._previewBills[idx] ? window._previewBills[idx].amount : '');
        input.value = orig;
        return;
    }
    // 普通数字，更新data-orig
    input.setAttribute('data-orig', val);
}

// 失焦后统一补齐正负号（支出 "-"、收入 "+"、结余无符号）
function handleAmountBlur(input, idx) {
    _handleAmountBlurCore(input, idx);
    _applyAmountSignToInput(input, idx);
}

function updatePreviewType(idx, val) {
    if (window._previewBills && window._previewBills[idx]) {
        window._previewBills[idx].type = val;
    }
    // 类型改变后立即同步该行金额的显示颜色与正负号（不重绘整表，避免输入框失焦）
    var tbody = document.getElementById('previewTbody');
    if (!tbody) return;
    var row = tbody.querySelectorAll('tr')[idx];
    if (!row) return;
    var cell = row.querySelector('td.amount-cell');
    if (!cell) return;
    cell.classList.remove('amount-income', 'amount-expense', 'amount-balance');
    cell.classList.add(val === '收入' ? 'amount-income' : (val === '结余' ? 'amount-balance' : 'amount-expense'));
    var amtInput = cell.querySelector('.preview-amount-input');
    if (amtInput) _applyAmountSignToInput(amtInput, idx);
}

// 调整预览行顺序：上移(-1) / 下移(+1)
function movePreviewRow(idx, delta) {
    var arr = window._previewBills;
    if (!arr || !arr.length) return;
    var j = idx + delta;
    if (j < 0 || j >= arr.length) return;
    var tmp = arr[idx];
    arr[idx] = arr[j];
    arr[j] = tmp;
    // 顺序变化后按索引保存的手动判定会错位，清空重算
    window._dupOverrides = {};
    showPreview(arr, window._previewUserId);
}

function deletePreviewRow(idx) {
    if (!window._previewBills) return;
    window._previewBills.splice(idx, 1);
    if (window._previewBills.length === 0) {
        document.getElementById('previewArea').style.display = 'none';
        document.getElementById('confirmImportBtn').disabled = true;
        toggleModal('previewModal', false);
        showToast('已删除全部行', 'info');
        return;
    }
    showPreview(window._previewBills, window._previewUserId);
}

// ===== 批量修改日期（复选框模式） =====
function toggleBatchDateMode() {
    var bar = document.getElementById('batchDateBar');
    var checkTh = document.getElementById('previewCheckTh');
    if (!bar || !checkTh) return;
    if (bar.style.display === 'flex') {
        // 关闭批量日期模式
        bar.style.display = 'none';
        checkTh.style.display = 'none';
        window._batchDateMode = false;
        showPreview(window._previewBills, window._previewUserId);
    } else {
        // 进入批量日期模式
        window._batchDateMode = true;
        bar.style.display = 'flex';
        checkTh.style.display = 'table-cell';
        // 设置默认日期为今天
        var today = new Date().toISOString().split('T')[0];
        document.getElementById('batchDateInput').value = today;
        showPreview(window._previewBills, window._previewUserId);
    }
}

function selectAllBatchDates(checked) {
    var checks = document.querySelectorAll('.batch-date-check');
    checks.forEach(function(cb) { cb.checked = checked; });
}

function confirmBatchDate() {
    var targetDate = document.getElementById('batchDateInput').value;
    if (!targetDate) {
        showToast('请先选择目标日期', 'error');
        return;
    }
    var checks = document.querySelectorAll('.batch-date-check:checked');
    if (checks.length === 0) {
        showToast('请至少勾选一条记录', 'error');
        return;
    }
    var count = 0;
    checks.forEach(function(cb) {
        var idx = parseInt(cb.getAttribute('data-idx'));
        if (!isNaN(idx) && window._previewBills && window._previewBills[idx]) {
            if (window._previewBills[idx].date !== targetDate) {
                window._previewBills[idx].date = targetDate;
                count++;
            }
        }
    });
    // 关闭批量日期模式
    document.getElementById('batchDateBar').style.display = 'none';
    document.getElementById('previewCheckTh').style.display = 'none';
    document.getElementById('previewCheckAll').checked = false;
    window._batchDateMode = false;
    if (count > 0) {
        showPreview(window._previewBills, window._previewUserId);
        showToast('已修改 ' + count + ' 条记录的日期为 ' + targetDate, 'success');
    } else {
        showPreview(window._previewBills, window._previewUserId);
        showToast('所选记录日期已是 ' + targetDate + '，无需修改', 'info');
    }
}

// ===== 预览区简易计算器 =====
window._calcLastFocusedInput = null;
document.addEventListener('focusin', function(e) {
    if (e.target && e.target.classList.contains('preview-amount-input')) {
        window._calcLastFocusedInput = e.target;
    }
});

function togglePreviewCalc() {
    var panel = document.getElementById('previewCalc');
    var btn = document.getElementById('calcToggleBtn');
    if (panel.style.display === 'none') {
        panel.style.display = 'block';
        if (btn) btn.textContent = '🧮 收起';
    } else {
        panel.style.display = 'none';
        if (btn) btn.textContent = '🧮 计算器';
    }
}

function calcInput(val) {
    var disp = document.getElementById('calcDisplay');
    var cur = disp.textContent;
    if (cur === '0' || cur === '错误') {
        // 如果当前是 0，且输入的不是运算符，则替换
        if ('0123456789.'.indexOf(val) >= 0) {
            disp.textContent = val;
        } else {
            disp.textContent = cur + val;
        }
    } else {
        // 避免连续两个运算符
        var last = cur.charAt(cur.length - 1);
        if ('+-*/'.indexOf(val) >= 0 && '+-*/'.indexOf(last) >= 0) {
            disp.textContent = cur.slice(0, -1) + val;
        } else {
            disp.textContent = cur + val;
        }
    }
}

function calcClear() {
    document.getElementById('calcDisplay').textContent = '0';
}

function calcBack() {
    var disp = document.getElementById('calcDisplay');
    var cur = disp.textContent;
    if (cur === '错误') {
        disp.textContent = '0';
        return;
    }
    if (cur.length <= 1) {
        disp.textContent = '0';
    } else {
        disp.textContent = cur.slice(0, -1);
    }
}

function calcEqual() {
    var disp = document.getElementById('calcDisplay');
    var expr = disp.textContent;
    if (expr === '' || expr === '错误') {
        disp.textContent = '0';
        return;
    }
    // 安全校验：只允许数字、运算符、小数点
    if (!/^[0-9+\-*/.]+$/.test(expr)) {
        disp.textContent = '错误';
        return;
    }
    try {
        var result = eval(expr);
        if (typeof result !== 'number' || !isFinite(result)) {
            disp.textContent = '错误';
        } else {
            // 保留2位小数
            disp.textContent = String(Math.round(result * 100) / 100);
        }
    } catch(e) {
        disp.textContent = '错误';
    }
}

function calcFill() {
    var disp = document.getElementById('calcDisplay');
    var val = disp.textContent;
    if (val === '错误' || val === '0' && disp.textContent.length === 1) {
        // 检查是否是真正的0还是表达式的一部分
    }
    // 先自动计算当前表达式
    calcEqual();
    val = disp.textContent;
    if (val === '错误' || val === '') return;
    var num = parseFloat(val);
    if (isNaN(num)) return;
    var input = window._calcLastFocusedInput;
    if (input && document.contains(input)) {
        var calcIdx = parseInt(input.getAttribute('data-idx'));
        input.value = num;
        // 触发 change 事件以更新预览数据
        input.dispatchEvent(new Event('change', { bubbles: true }));
        // 补齐正负号（符号显示在输入框内）
        if (!isNaN(calcIdx)) _applyAmountSignToInput(input, calcIdx);
        showToast('已填入金额: ' + num, 'success');
    } else {
        showToast('请先点击预览中的金额输入框', 'info');
    }
}

function confirmImport() {
    var selectEl = document.getElementById('importUser');
    var userId = window._previewUserId || (selectEl ? selectEl.value : '');
    var bills = window._previewBills;
    if (!bills || bills.length === 0) {
        showToast('没有可导入的数据', 'error');
        return;
    }
    if (!userId) {
        // 允许先上传文件再选账单户，但导入前必须选定
        _blinkImportUser();
        return;
    }
    window._previewUserId = userId;

    // 关键修复：用最终确定的账单户重新检测重复。
    // 预览时若还没选账单户（userId 为空），那时的检测结果不可靠，必须重算。
    var dupResults = _checkDuplicatesMixed(bills, userId);
    if (window._dupOverrides) {
        Object.keys(window._dupOverrides).forEach(function(k) {
            var i = parseInt(k, 10);
            if (!dupResults[i]) return;
            if (window._dupOverrides[k] === 'confirm') {
                dupResults[i].isDuplicate = true;
                dupResults[i].noteMatch = true;
            } else if (window._dupOverrides[k] === 'dismiss') {
                dupResults[i].isDuplicate = false;
                dupResults[i].noteMatch = false;
            }
        });
    }
    window._dupResults = dupResults;

    var dupCount = dupResults.filter(function(d) { return d.isDuplicate; }).length;
    var existDupCount = dupResults.filter(function(d) { return d.isDuplicate && !d.inBatch; }).length;
    var batchDupCount = dupResults.filter(function(d) { return d.isDuplicate && d.inBatch; }).length;
    var crossDupCount = dupResults.filter(function(d) { return d.isDuplicate && d.crossUser; }).length;

    // 导入前给出明确警告（不能只靠顶部小横条，容易被忽略）
    if (dupCount > 0) {
        var tip = '⚠️ 检测到 ' + dupCount + ' 条重复记录\n\n';
        if (existDupCount > 0) tip += '· 与已有账单重复：' + existDupCount + ' 条\n';
        if (crossDupCount > 0) tip += '· 其中 ' + crossDupCount + ' 条在「其他账单户」下已存在，可能选错账单户\n';
        if (batchDupCount > 0) tip += '· 本次导入内部重复：' + batchDupCount + ' 条\n';
        tip += '\n点「确定」自动跳过这些重复，只导入其余 ' + (bills.length - dupCount) + ' 条；\n'
            + '点「取消」返回预览，点行内的 ⚠️重复 / ⚠️疑似 标签可逐条查看对比，\n'
            + '若两笔都真实存在（如同一客户同一天付了两笔同额款项），选「不是重复」两笔都会导入。';
        if (!confirm(tip)) return;
    }

    var count = 0;
    var skipCount = 0;
    var importedIds = [];
    bills.forEach(function(b, idx) {
        if (!b.date) b.date = new Date().toISOString().split('T')[0];
        // 跳过重复数据
        if (dupResults[idx] && dupResults[idx].isDuplicate) {
            skipCount++;
            return;
        }
        var newBill = {
            id: generateId('bill'),
            userId: b.userId || userId,
            date: b.date,
            type: b.type || '支出',
            amount: b.amount || 0,
            note: b.note || '',
            source: b.source === '手动补录' ? '手动补录' : '导入',
            createdAt: Date.now(),
            updatedAt: new Date().toISOString()
        };
        APP_DATA.bills.push(newBill);
        initBillFieldTimestamps(newBill);
        importedIds.push(newBill.id);
        count++;
    });

    if (count === 0) {
        showToast('全部 ' + skipCount + ' 条均为重复数据，未导入任何记录', 'info');
        return;
    }

    saveData();
    // 记住这次导入的账单，失败时可在汇总页「更改账单户 / 撤回本次导入」
    saveLastImportInfo(importedIds, userId);
    closeImportModal();
    
    var msg = '成功导入 ' + count + ' 条记录';
    if (skipCount > 0) {
        msg += '，已自动跳过 ' + skipCount + ' 条重复数据';
    }
    showToast(msg, 'success');
    renderHomeView();
}

// ==================== 最近一次导入的补救入口（更改账单户 / 撤回重录） ====================
var _LAST_IMPORT_KEY = 'billApp_lastImport';

function saveLastImportInfo(ids, userId) {
    try {
        localStorage.setItem(_LAST_IMPORT_KEY, JSON.stringify({
            ids: ids || [], userId: userId || '', at: Date.now()
        }));
    } catch (e) {}
    renderLastImportBar();
}

// 只保留「还在的」账单，删掉的不再提示
function getLastImportInfo() {
    try {
        var raw = localStorage.getItem(_LAST_IMPORT_KEY);
        if (!raw) return null;
        var o = JSON.parse(raw);
        if (!o || !o.ids || !o.ids.length) return null;
        var alive = o.ids.filter(function(id) {
            return APP_DATA.bills.some(function(b) { return b.id === id; });
        });
        if (!alive.length) return null;
        o.ids = alive;
        return o;
    } catch (e) { return null; }
}

function clearLastImportInfo(silent) {
    try { localStorage.removeItem(_LAST_IMPORT_KEY); } catch (e) {}
    var bar = document.getElementById('lastImportBar');
    if (bar) bar.innerHTML = '';
    if (!silent) showToast('已关闭导入提醒', 'info');
}

function renderLastImportBar() {
    var bar = document.getElementById('lastImportBar');
    if (!bar) return;
    var info = getLastImportInfo();
    if (!info) { bar.innerHTML = ''; return; }
    var opts = APP_DATA.billUsers.map(function(u) {
        return '<option value="' + u.id + '"' + (u.id === info.userId ? ' selected' : '') + '>' + escapeHtml(u.name) + '</option>';
    }).join('');
    bar.innerHTML = '<div class="last-import-bar">' +
        '<span class="last-import-text">📥 上次导入 <strong>' + info.ids.length + '</strong> 条到【' + escapeHtml(_billUserName(info.userId)) + '】' +
        '<span class="last-import-hint">选错账单户？在这里直接改</span></span>' +
        '<select id="lastImportUserSel" class="filter-user-select">' + opts + '</select>' +
        '<button class="last-import-btn" onclick="applyLastImportUser()">更改账单户</button>' +
        '<button class="last-import-btn danger" onclick="undoLastImport()">撤回本次导入</button>' +
        '<button class="last-import-btn ghost" onclick="clearLastImportInfo()" title="关闭提醒">×</button>' +
        '</div>';
}

function applyLastImportUser() {
    var info = getLastImportInfo();
    if (!info) return;
    var sel = document.getElementById('lastImportUserSel');
    var uid = sel ? sel.value : '';
    if (!uid) { showToast('请先选择账单户', 'error'); return; }
    if (uid === info.userId) { showToast('账单户没有变化', 'info'); return; }
    var n = 0;
    info.ids.forEach(function(id) {
        var b = APP_DATA.bills.find(function(x) { return x.id === id; });
        if (!b) return;
        b.userId = uid;
        b.updatedAt = new Date().toISOString();
        n++;
    });
    info.userId = uid;
    try { localStorage.setItem(_LAST_IMPORT_KEY, JSON.stringify(info)); } catch (e) {}
    saveData();
    syncPushForce();
    renderHomeView();
    showToast('已把上次导入的 ' + n + ' 条账单改为【' + _billUserName(uid) + '】', 'success');
}

function undoLastImport() {
    var info = getLastImportInfo();
    if (!info) return;
    if (!confirm('确定撤回上次导入的 ' + info.ids.length + ' 条账单吗？\n撤回后这些账单会被删除（并记录墓碑，不会被云同步拉回来）。')) return;
    var idSet = {};
    info.ids.forEach(function(id) {
        if (!APP_DATA.bills.some(function(x) { return x.id === id; })) return;
        _deletedBills[id] = new Date().toISOString();
        idSet[id] = 1;
    });
    _saveDeletedBills();
    APP_DATA.bills = APP_DATA.bills.filter(function(b) { return !idSet[b.id]; });
    saveData();
    syncPushForce();
    clearLastImportInfo(true);
    renderHomeView();
    showToast('已撤回 ' + Object.keys(idSet).length + ' 条账单', 'success');
}

// ==================== 拍照功能 ====================
function openCamera() {
    // 移动端优先使用原生相机（file input + capture，兼容性最好）
    if (window.innerWidth <= 768) {
        var cameraInput = document.getElementById('cameraInput');
        if (cameraInput) {
            cameraInput.click();
            return;
        }
        // 降级：全屏拍照
        openFullscreenCamera();
        return;
    }
    // PC端使用弹窗内拍照
    var video = document.getElementById('cameraVideo');
    document.getElementById('cameraContainer').style.display = 'block';
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function(stream) {
        video.srcObject = stream;
        video.play().catch(function() {});
        window._cameraStream = stream;
    }).catch(function(err) {
        showToast('无法打开摄像头：' + err.message, 'error');
    });
}

function closeCamera() {
    var video = document.getElementById('cameraVideo');
    if (window._cameraStream) {
        window._cameraStream.getTracks().forEach(function(t) { t.stop(); });
        window._cameraStream = null;
    }
    video.srcObject = null;
    document.getElementById('cameraContainer').style.display = 'none';
}

function capturePhoto() {
    var video = document.getElementById('cameraVideo');
    var canvas = document.getElementById('cameraCanvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    canvas.toBlob(function(blob) {
        closeCamera();
        processImageOCR(blob);
    }, 'image/jpeg', 0.9);
}

// 全屏拍照（移动端）
function openFullscreenCamera() {
    var fsCam = document.getElementById('fullscreenCamera');
    var video = document.getElementById('fsCameraVideo');
    fsCam.style.display = 'block';
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function(stream) {
        video.srcObject = stream;
        video.play().catch(function() {});
        window._fsCameraStream = stream;
    }).catch(function(err) {
        showToast('无法打开摄像头：' + err.message, 'error');
        fsCam.style.display = 'none';
    });
}

function closeFullscreenCamera() {
    var video = document.getElementById('fsCameraVideo');
    if (window._fsCameraStream) {
        window._fsCameraStream.getTracks().forEach(function(t) { t.stop(); });
        window._fsCameraStream = null;
    }
    video.srcObject = null;
    document.getElementById('fullscreenCamera').style.display = 'none';
}

function captureFullscreenPhoto() {
    var video = document.getElementById('fsCameraVideo');
    var canvas = document.getElementById('fsCameraCanvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    canvas.toBlob(function(blob) {
        closeFullscreenCamera();
        processImageOCR(blob);
    }, 'image/jpeg', 0.9);
}

function handleCameraCapture(input) {
    var file = (input && input.files) ? input.files[0] : null;
    if (!file) return;
    // 多图模式：拍照也进批量队列，凑齐后一次性识别
    if (window._ocrBatchActive) {
        addFilesToBatch([file]);
    } else {
        processImageOCR(file);
    }
    input.value = '';
}

// ==================== OCR 截图识别 ====================
// ============================================================
// 🔒【锁定】preprocessImage：图片预处理（勿改，已针对微信账单精调）
//   - 3x放大 + 平滑 + 高对比度二值化
//   - 黄色金额变纯黑、浅灰日期(如#999)加深、肤色头像涂白
//   - 云端OCR(baidu/tencent)走原图直传分支
//   后续改其他格式时不要动此函数
// ============================================================
function preprocessImage(file) {
    return new Promise(function(resolve, reject) {
        var img = new Image();
        img.onload = function() {
            var MAX_DIM = 2000;
            var origW = img.width, origH = img.height;
            var scale = 3;  // 3x放大，文字更大更清晰，利于Tesseract识别小字
            if (Math.max(origW, origH) * scale > MAX_DIM) {
                scale = MAX_DIM / Math.max(origW, origH);
            }
            var canvas = document.createElement('canvas');
            canvas.width = Math.floor(origW * scale);
            canvas.height = Math.floor(origH * scale);
            var ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = true;  // 平滑放大，减少锯齿，文字更清晰
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            var imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            var data = imageData.data;

            // 云端OCR（百度/腾讯）使用原图效果更好，跳过自定义预处理
            var engine = (typeof _ocrEngine !== 'undefined') ? _ocrEngine : 'tesseract';
            if (engine === 'baidu' || engine === 'tencent') {
                ctx.putImageData(imageData, 0, 0);
                resolve(canvas);
                return;
            }

            // 本地Tesseract预处理：白底深字/浅灰字的高对比度二值化
            // 微信账单列表：白底 + 深灰主文字(约#444) + 浅灰日期(约#999) + 黄色金额
            for (var i = 0; i < data.length; i += 4) {
                var r = data[i], g = data[i + 1], b = data[i + 2];
                var gray = 0.299 * r + 0.587 * g + 0.114 * b;

                // 黄色金额：放宽识别范围，识别所有橙黄色系
                // 微信账单金额通常是 rgb(229,162,43) 这种橙黄色
                var isYellowish = r > 170 && r < 255 && g > 120 && g < 200 && b < 100 && r > b + 60 && g > b + 30;
                // 排除肤色（肤色R<G<B，黄色R>G>B）
                var isSkin = r > 150 && g > 110 && b > 80 && r >= g - 30 && g >= b - 20;
                // 仅当是黄色且非肤色才处理
                isYellowish = isYellowish && !isSkin;

                // 白色或接近白色背景 -> 纯白（255）
                var isWhite = gray > 230;

                // 浅灰文字（如日期 #999）-> 加深为深灰（约 #333，值51）
                var isLightText = gray >= 130 && gray <= 230;

                // 深色文字（主文字 #444、黑色）-> 纯黑（0）
                var isDarkText = gray < 130;

                if (isYellowish) {
                    // 黄色金额 -> 纯黑（突出，便于Tesseract识别）
                    data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
                } else if (isWhite) {
                    // 背景 -> 纯白
                    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
                } else if (isLightText) {
                    // 浅灰文字（日期）-> 加深到深灰，比背景更黑
                    var val = Math.max(0, gray - 90);
                    data[i] = val; data[i + 1] = val; data[i + 2] = val;
                } else if (isDarkText) {
                    // 深色主文字 -> 纯黑
                    data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
                } else if (isSkin) {
                    // 肤色头像背景 -> 纯白（去掉干扰）
                    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
                } else {
                    // 兜底：保持原灰度
                    data[i] = gray; data[i + 1] = gray; data[i + 2] = gray;
                }
            }
            ctx.putImageData(imageData, 0, 0);
            resolve(canvas);
        };
        img.onerror = reject;
        img.src = URL.createObjectURL(file);
    });
}

// ============================================================
// ✨【新增】preprocessImageForTransfer：微信转账详情页专用预处理
//   与preprocessImage不同：
//   - 不做激进的浅灰→黑色处理（避免破坏大字号标题/金额）
//   - 头像圆形区域保留原色
//   - 仅做基本放大和清晰化
//   - 用于微信转账/红包等详情页
// ============================================================
function preprocessImageForTransfer(file) {
    return new Promise(function(resolve, reject) {
        var img = new Image();
        img.onload = function() {
            var MAX_DIM = 2400;
            var origW = img.width, origH = img.height;
            var scale = 4;  // 4x放大，标题/金额字号超大，需要更大放大
            if (Math.max(origW, origH) * scale > MAX_DIM) {
                scale = MAX_DIM / Math.max(origW, origH);
            }
            var canvas = document.createElement('canvas');
            canvas.width = Math.floor(origW * scale);
            canvas.height = Math.floor(origH * scale);
            var ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            // 专门增强大字号橙色/黑色金额（如 -50.00、-2000.00）
            // 微信支付金额是橙黄色 #FA9D3B，大字号黑色（如 -2000.00）也可能被识别错
            var imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            var data = imageData.data;
            for (var i = 0; i < data.length; i += 4) {
                var r = data[i], g = data[i + 1], b = data[i + 2];
                var gray = 0.299 * r + 0.587 * g + 0.114 * b;
                // 橙色金额（放宽识别范围）：r大、g中、b小
                var isOrange = r > 180 && g > 100 && g < 200 && b < 130 && r > b + 50;
                // 大字号黑色数字（深灰）
                var isDeepDark = gray > 0 && gray < 100;
                // 白色背景保持
                var isWhite = gray > 240;
                if (isOrange) {
                    // 橙色金额 → 纯黑（突出，让Tesseract识别）
                    data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
                } else if (isDeepDark && !isWhite) {
                    // 已经是深色，保持
                } else if (isWhite) {
                    // 背景保持白
                }
                // 其他颜色（头像、中间灰色）保持原色
            }
            ctx.putImageData(imageData, 0, 0);
            resolve(canvas);
        };
        img.onerror = reject;
        img.src = URL.createObjectURL(file);
    });
}

// ==================== OCR 学习引擎 ====================
// 通过关键词指纹匹配+用户修正，让OCR识别越用越准
var _OCR_LEARN = (function() {
    var STORE_KEY = 'ocrLearningRules';

    // 通用OCR噪声词（不参与指纹提取）
    var GENERIC_WORDS = [
        '转账','微信','支付宝','银行','金额','时间','接收','发送','当前','状态',
        '对方','已收','支付','收款','付款','说明','方式','零钱','单号','转账时间',
        '收款时间','交易','账单','记录','收入','支出','余额','消费','商户','成功',
        '失败','处理','申请','转入','已到','钱袋','到账','确认','备注','附加','信息',
        '编号','参考','流水','对方已','币种','人民币','手续费','优惠','红包','充值',
        '提现','转入零','可退','可转','账单详情','限额','免费','提现免','当前状态',
        '资金','往来','往来款','转出','转给','国币'
    ];

    // 提取关键词指纹：从OCR文本中提取代表截屏特征的中文词
    function extractFingerprint(text) {
        // 去除所有非中文字符
        var cn = text.replace(/[a-zA-Z0-9\s\.\,\，\。\-\—\:\：\|\/\\\(\)\（\）\+\-\*\/\=\@\#\$\%\^\&\~\`\[\]\{\}\;\'\"\<\>\?\!\！\？\、\；\：\""\'\'\…\+\-×÷＝¥￥\+\-]/g, '');
        // 额外去掉常见分隔符
        cn = cn.replace(/[的了吗呢吧着在和到向从被把对会可以这那是/]/g, '');

        var keywords = [];
        // 提取2~8字中文片段，优先长词
        for (var len = 8; len >= 2; len--) {
            for (var i = 0; i <= cn.length - len; i++) {
                var seg = cn.substring(i, i + len);
                // 必须是纯中文
                if (!/^[\u4e00-\u9fa5]+$/.test(seg)) continue;
                // 过滤单字重复（如"呵呵呵"）和纯数字替换
                if (/(.)\1{3,}/.test(seg)) continue;
                // 过滤通用噪声词
                if (GENERIC_WORDS.indexOf(seg) !== -1) continue;
                keywords.push(seg);
            }
        }

        // 去重
        var seen = {};
        var unique = [];
        for (var k = 0; k < keywords.length; k++) {
            if (!seen[keywords[k]]) {
                seen[keywords[k]] = true;
                unique.push(keywords[k]);
            }
        }
        // 按长度降序，取前8个
        unique.sort(function(a, b) { return b.length - a.length; });
        return unique.slice(0, 8);
    }

    // Jaccard 相似度计算
    function calcSimilarity(fp1, fp2) {
        if (!fp1 || !fp2 || fp1.length === 0 || fp2.length === 0) return 0;
        var set1 = {};
        var set2 = {};
        fp1.forEach(function(w) { set1[w] = true; });
        fp2.forEach(function(w) { set2[w] = true; });
        var intersection = 0;
        var union = 0;
        for (var w in set1) { union++; if (set2[w]) intersection++; }
        for (var w2 in set2) { if (!set1[w2]) union++; }
        return union === 0 ? 0 : intersection / union;
    }

    // 加载所有学习规则
    function loadRules() {
        return _IDB.getItem(STORE_KEY).then(function(raw) {
            if (!raw) return [];
            try { return typeof raw === 'string' ? JSON.parse(raw) : raw; }
            catch(e) { return []; }
        });
    }

    // 保存规则
    function saveRules(rules) {
        return _IDB.setItem(STORE_KEY, JSON.stringify(rules));
    }

    // 匹配OCR文本：返回 {rule, similarity, autoApply}
    function matchBest(ocrText) {
        var fp = extractFingerprint(ocrText);
        if (fp.length < 2) return Promise.resolve(null);

        return loadRules().then(function(rules) {
            var best = null;
            var bestSim = 0;
            for (var i = 0; i < rules.length; i++) {
                var sim = calcSimilarity(fp, rules[i].fingerprint);
                if (sim > bestSim) {
                    bestSim = sim;
                    best = rules[i];
                }
            }
            if (!best || bestSim < 0.35) {
                console.log('[学习引擎] 匹配结果: 未命中 (最佳相似度=' + (bestSim ? bestSim.toFixed(3) : 'N/A') + ', 阈值=0.35)');
                return null;
            }

            // 使用次数加权：高频规则稍降阈值
            var useBoost = Math.min((best.useCount || 1) * 0.03, 0.15);
            var effectiveSim = bestSim + useBoost;
            console.log('[学习引擎] 匹配结果: ✓命中 | 原始=' + bestSim.toFixed(3) + ' 加权=' + effectiveSim.toFixed(3) + ' | 解析器=' + (best.screenshotType || '无') + ' | 指纹=' + (best.fingerprint||[]).slice(0,3).join(','));

            return {
                rule: best,
                similarity: bestSim,
                effectiveSimilarity: effectiveSim,
                autoApply: effectiveSim >= 0.55
            };
        });
    }

    // 自动修正bills，同时返回规则中记录的截图类型
    function autoCorrect(bills, ocrText, currentScreenshotType) {
        // 【保护】已锁定的识别模式不应用学习修正，防止错误学习规则破坏精调结果
        var LOCKED_TYPES = ['wechatBill', 'wechatTransfer', 'singlePayment'];
        if (LOCKED_TYPES.indexOf(currentScreenshotType) !== -1) {
            console.log('[OCR学习] 🔒 当前为锁定模式(' + currentScreenshotType + ')，跳过学习修正以保护识别精度');
            return Promise.resolve({ bills: bills, applied: false, match: null, correctionCount: 0, screenshotType: currentScreenshotType || null });
        }
        return matchBest(ocrText).then(function(match) {
            if (!match) return { bills: bills, applied: false, match: null, correctionCount: 0, screenshotType: null };

            var rule = match.rule;
            var corrected = 0;

            bills.forEach(function(b) {
                var fields = [];
                if (rule.corrections.note && b.note !== rule.corrections.note) {
                    b.note = rule.corrections.note;
                    fields.push('备注');
                }
                if (rule.corrections.type && b.type !== rule.corrections.type) {
                    b.type = rule.corrections.type;
                    fields.push('类型');
                }
                // 金额：仅当当前金额缺失/无效时才填充，避免覆盖每笔不同的真实金额
                if (rule.corrections.amount != null && rule.corrections.amount !== '' && !isNaN(rule.corrections.amount) &&
                    (!b.amount || b.amount === 0 || isNaN(b.amount))) {
                    b.amount = parseFloat(rule.corrections.amount);
                    fields.push('金额');
                }
                // 日期：仅当当前日期为空时才填充
                if (rule.corrections.date && (!b.date || b.date === '')) {
                    b.date = rule.corrections.date;
                    fields.push('日期');
                }
                if (fields.length > 0) {
                    b._learnCorrected = true;
                    b._learnFields = fields;
                    b._learnField = fields.join('+');
                    corrected += fields.length;
                }
            });

            // 更新使用次数（异步，不阻塞）
            if (corrected > 0) {
                rule.useCount = (rule.useCount || 0) + corrected;
                rule.lastUsed = Date.now();
                loadRules().then(function(rules) {
                    for (var i = 0; i < rules.length; i++) {
                        if (rules[i].id === rule.id) {
                            rules[i].useCount = rule.useCount;
                            rules[i].lastUsed = rule.lastUsed;
                            break;
                        }
                    }
                    return saveRules(rules);
                }).catch(function() {});
            }

            return {
                bills: bills,
                applied: corrected > 0,
                match: match,
                correctionCount: corrected,
                screenshotType: rule.screenshotType || null
            };
        }).catch(function() {
            return { bills: bills, applied: false, match: null, correctionCount: 0, screenshotType: null };
        });
    }

    // 添加/更新学习规则
    // screenshotType 参数：记住当前使用的解析器类型，下次直接复用
    function addRule(ocrText, correctedBill, screenshotType) {
        return loadRules().then(function(rules) {
            var fp = extractFingerprint(ocrText);
            if (fp.length < 2) return;

            // 检查是否已有 >90% 相似的规则 → 更新而非新增
            for (var i = 0; i < rules.length; i++) {
                var sim = calcSimilarity(fp, rules[i].fingerprint);
                if (sim > 0.85) {
                    rules[i].fingerprint = fp;
                    rules[i].corrections = {
                        note: correctedBill.note || rules[i].corrections.note,
                        type: correctedBill.type || rules[i].corrections.type,
                        amount: (correctedBill.amount != null && correctedBill.amount !== '' && !isNaN(correctedBill.amount)) ? correctedBill.amount : rules[i].corrections.amount,
                        date: correctedBill.date || rules[i].corrections.date
                    };
                    // 更新截图类型（如果有的话）
                    if (screenshotType) {
                        rules[i].screenshotType = screenshotType;
                    }
                    rules[i].useCount = (rules[i].useCount || 0) + 1;
                    rules[i].lastUsed = Date.now();
                    rules[i].ocrSample = ocrText.substring(0, 500);
                    return saveRules(rules);
                }
            }

            // 新增规则
            var rule = {
                id: 'learn_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
                fingerprint: fp,
                corrections: {
                    note: correctedBill.note || '',
                    type: correctedBill.type || '支出',
                    amount: (correctedBill.amount != null && correctedBill.amount !== '' && !isNaN(correctedBill.amount)) ? correctedBill.amount : null,
                    date: correctedBill.date || null
                },
                screenshotType: screenshotType || null,
                useCount: 1,
                createdAt: Date.now(),
                lastUsed: Date.now(),
                ocrSample: ocrText.substring(0, 500)
            };
            rules.push(rule);
            return saveRules(rules);
        });
    }

    // 删除规则
    function deleteRule(ruleId) {
        return loadRules().then(function(rules) {
            return saveRules(rules.filter(function(r) { return r.id !== ruleId; }));
        });
    }

    // 获取所有规则（含统计）
    function getRules() {
        return loadRules().then(function(rules) {
            return rules.sort(function(a, b) { return (b.useCount || 0) - (a.useCount || 0); });
        });
    }

    // 规则总数
    function getRuleCount() {
        return loadRules().then(function(rules) { return rules.length; });
    }

    return {
        extractFingerprint: extractFingerprint,
        match: matchBest,
        autoCorrect: autoCorrect,
        addRule: addRule,
        deleteRule: deleteRule,
        getRules: getRules,
        getRuleCount: getRuleCount,
        calcSimilarity: calcSimilarity
    };
})();

// ==================== 多引擎OCR识别 ====================
// OCR引擎配置：tesseract(本地) / baidu(百度AI) / tencent(腾讯云) / local(本地模型服务)
var _ocrEngine = 'tesseract';      // 当前选择的OCR引擎（默认Tesseract，用户可在设置页改）
var _defaultOcrEngine = 'tesseract'; // 设置页保存的默认引擎（识别完自动恢复至此）
var _localOcrUrl = 'http://localhost:9001/ocr'; // 本地模型服务端点（RapidOCR 等）
var _baiduAccessToken = null;        // 百度API access_token缓存
var _baiduTokenExpire = 0;           // 百度token过期时间戳

// 加载OCR引擎配置
function loadOCRConfig() {
    // 默认密钥配置（仅当没有已保存配置时自动写入）
    var DEFAULTS = {
        engine: 'tesseract',
        corsProxy: 'http://localhost:9000',
        localOcrUrl: 'http://localhost:9001/ocr',
        baiduApiKey: 'WR0LleTEML63Cip7xlYijarq',
        baiduSecretKey: 'QAp4oABsIQ8w20h1p8KowxQleCTlHgbD',
        tencentSecretId: 'AKIDTH0d8d4Vo02sBKJ6h7OVQGwQhnhQwlPv',
        tencentSecretKey: 'MWWJvLhsvSwELeliVBj7JKEyb5TfeSL'
    };

    _IDB.getItem('billApp_ocrConfig').then(function(data) {
        var cfg = null;
        if (data) {
            try { cfg = typeof data === 'string' ? JSON.parse(data) : data; } catch(e) {}
        }
        // 无已保存配置时，自动写入默认密钥
        if (!cfg) {
            cfg = DEFAULTS;
            _IDB.setItem('billApp_ocrConfig', JSON.stringify(DEFAULTS));
            console.log('[OCR引擎] 首次使用，已自动配置默认密钥');
        } else {
            // 补充缺失字段，以及空字符串字段
            var updated = false;
            for (var k in DEFAULTS) {
                if (!(k in cfg) || !cfg[k]) { cfg[k] = DEFAULTS[k]; updated = true; }
            }
            if (updated) {
                _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
                console.log('[OCR引擎] 补充空字段，已写入默认密钥');
            }
        }

        // 应用到全局
        if (cfg.engine) { _ocrEngine = cfg.engine; _defaultOcrEngine = cfg.engine; }
        if (cfg.localOcrUrl) _localOcrUrl = cfg.localOcrUrl;
        if (cfg.baiduApiKey && cfg.baiduSecretKey) {
            window._baiduApiKey = cfg.baiduApiKey;
            window._baiduSecretKey = cfg.baiduSecretKey;
            console.log('[OCR引擎] ✓ 百度密钥已加载: API Key=' + cfg.baiduApiKey.substring(0,8) + '...');
        } else {
            console.log('[OCR引擎] ✗ 百度密钥未配置（请在设置页填入并保存）');
        }
        if (cfg.tencentSecretId && cfg.tencentSecretKey) {
            window._tencentSecretId = cfg.tencentSecretId;
            window._tencentSecretKey = cfg.tencentSecretKey;
        }
        if (cfg.corsProxy !== undefined) _ocrProxy = cfg.corsProxy;
        if (cfg.modelSource !== undefined) _ocrModelSource = cfg.modelSource || '';
        console.log('[OCR引擎] 配置已加载，引擎=' + _ocrEngine + '，百度=' + (!!window._baiduApiKey) + '，腾讯=' + (!!window._tencentSecretId) + '，代理=' + (_ocrProxy ? '已配置' : '无') + '，模型源=' + (_ocrModelSource || '默认'));

        // 更新UI
        updateOCREngineUI();
        updateOCRConfigUI();
    });
}

// 获取当前引擎
function getOCREngine() { return _ocrEngine; }

// 设置OCR引擎（工具栏临时切换，不持久化，识别完自动回Tesseract）
function setOCREngine(engine) {
    var prevEngine = _ocrEngine;
    _ocrEngine = engine;
    updateOCREngineUI();
    console.log('[OCR引擎] 临时切换至:', engine);
    var names = { tesseract: 'Tesseract(本地)', baidu: '百度AI', tencent: '腾讯云', local: '本地模型', browser: '本地强模型' };
    if (engine !== 'tesseract') {
        showToast('⚡ 临时使用 ' + (names[engine] || engine) + '（识别完成后自动回到Tesseract）', 'info', 3000);
    }
    // 如果引擎切换了且当前已有加载的图片，显示"重新识别"按钮
    if (engine !== prevEngine && engine !== 'tesseract') {
        var previewDiv = document.getElementById('imagePreview');
        if (previewDiv && previewDiv.style.display !== 'none') {
            var btn = document.getElementById('btnReRecognize');
            if (btn) btn.classList.add('visible');
        }
    }
}

// 恢复引擎为设置页保存的默认引擎
function resetOCREngineToDefault() {
    // 默认引擎回退为设置页保存的引擎（用户可在设置页改成本地模型/百度/腾讯等）
    var defaultEngine = (typeof _defaultOcrEngine !== 'undefined' && _defaultOcrEngine) ? _defaultOcrEngine : 'tesseract';
    if (_ocrEngine !== defaultEngine) {
        _ocrEngine = defaultEngine;
        updateOCREngineUI();
        var reBtn = document.getElementById('btnReRecognize');
        if (reBtn) reBtn.classList.remove('visible');
        console.log('[OCR引擎] 自动恢复为默认引擎 百度AI');
    }
}

// 更新导入工具栏的引擎按钮状态
function updateOCREngineUI() {
    var btns = document.querySelectorAll('.btn-ocr-engine');
    btns.forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.engine === _ocrEngine);
    });
    // 同步设置页面的下拉框
    var sel = document.getElementById('ocrEngineSelect');
    if (sel) sel.value = _ocrEngine;
}

// 更新OCR引擎徽章文字和样式（独立函数）
function updateOCREngineBadge() {
    var badge = document.getElementById('ocrEngineBadge');
    if (!badge) return;
    var engine = window._ocrActualEngine || _ocrEngine || 'tesseract';
    var isFallback = String(engine).indexOf('fallback') >= 0;
    if (engine === 'baidu' || engine === 'tencent') {
        badge.textContent = (engine === 'baidu' ? '☁️ 百度AI' : '☁️ 腾讯云');
        badge.className = 'ocr-engine-badge cloud';
    } else if (engine === 'local') {
        badge.textContent = '💻 本地模型';
        badge.className = 'ocr-engine-badge local';
    } else if (engine === 'browser') {
        badge.textContent = '🧠 本地强模型';
        badge.className = 'ocr-engine-badge local';
    } else if (isFallback) {
        badge.textContent = (engine.indexOf('baidu') >= 0 ? '⚠️ 百度失败→本地' : '⚠️ 腾讯失败→本地');
        badge.className = 'ocr-engine-badge fallback';
    } else {
        badge.textContent = '💻 Tesseract';
        badge.className = 'ocr-engine-badge';
    }
}

// 保存引擎选择到 IndexedDB
function saveOCREngineSetting() {
    loadOCRConfigFull().then(function(cfg) {
        cfg.engine = _ocrEngine;
        _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
    });
}

// 读取完整OCR配置
function loadOCRConfigFull() {
    return _IDB.getItem('billApp_ocrConfig').then(function(data) {
        var cfg = {};
        if (data) {
            try { cfg = typeof data === 'string' ? JSON.parse(data) : data; } catch(e) {}
        }
        if (!cfg.engine) cfg.engine = 'tesseract';
        return cfg;
    });
}

// 保存百度OCR配置
function saveBaiduOcrConfig() {
    var apiKey = (document.getElementById('baiduApiKey').value || '').trim();
    var secretKey = (document.getElementById('baiduSecretKey').value || '').trim();
    if (!apiKey || !secretKey) {
        showToast('API Key 和 Secret Key 不能为空', 'error');
        return;
    }
    window._baiduApiKey = apiKey;
    window._baiduSecretKey = secretKey;
    _baiduAccessToken = null;
    _baiduTokenExpire = 0;
    loadOCRConfigFull().then(function(cfg) {
        cfg.baiduApiKey = apiKey;
        cfg.baiduSecretKey = secretKey;
        return _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
    }).then(function() {
        console.log('[OCR引擎] ✓ 百度密钥已保存到 IndexedDB');
        var st = document.getElementById('baiduConfigStatus');
        if (st) { st.textContent = '✓ 已保存'; st.style.color = '#22c55e'; setTimeout(function(){st.textContent='';},3000); }
        showToast('百度OCR配置已保存', 'success');
    }).catch(function(err) {
        console.error('[OCR引擎] 保存百度配置失败:', err);
        showToast('保存失败: ' + (err.message || err), 'error');
    });
}

// 保存腾讯OCR配置
function saveTencentOcrConfig() {
    var sid = (document.getElementById('tencentSecretId').value || '').trim();
    var skey = (document.getElementById('tencentSecretKey').value || '').trim();
    if (!sid || !skey) {
        showToast('SecretId 和 SecretKey 不能为空', 'error');
        return;
    }
    window._tencentSecretId = sid;
    window._tencentSecretKey = skey;
    loadOCRConfigFull().then(function(cfg) {
        cfg.tencentSecretId = sid;
        cfg.tencentSecretKey = skey;
        _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
        var st = document.getElementById('tencentConfigStatus');
        if (st) { st.textContent = '✓ 已保存'; st.style.color = '#22c55e'; setTimeout(function(){st.textContent='';},3000); }
        showToast('腾讯云OCR配置已保存', 'success');
    });
}

// 保存本地模型服务端点
function saveLocalOcrConfig() {
    var input = document.getElementById('localOcrUrl');
    if (!input) return;
    var url = (input.value || '').trim();
    if (!url) {
        showToast('本地模型端点不能为空', 'error');
        return;
    }
    _localOcrUrl = url;
    loadOCRConfigFull().then(function(cfg) {
        cfg.localOcrUrl = url;
        return _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
    }).then(function() {
        var st = document.getElementById('localOcrStatus');
        if (st) { st.textContent = '✓ 已保存'; st.style.color = '#22c55e'; setTimeout(function(){st.textContent='';},3000); }
        showToast('本地模型端点已保存', 'success');
    }).catch(function(err) {
        showToast('保存失败: ' + (err.message || err), 'error');
    });
}

// 保存自定义模型下载源（国内镜像前缀）
function saveOcrModelSource() {
    var input = document.getElementById('modelSourceUrl');
    if (!input) return;
    var url = (input.value || '').trim();
    if (url && !/^https?:\/\//i.test(url)) {
        showToast('模型源需以 http:// 或 https:// 开头', 'error');
        return;
    }
    _ocrModelSource = url;
    loadOCRConfigFull().then(function(cfg) {
        cfg.modelSource = url;
        return _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
    }).then(function() {
        // 换源后强制下次重新下载/校验
        _browserOcrEngine = null; _browserOcrInit = null;
        var st = document.getElementById('modelSourceStatus');
        if (st) { st.textContent = '✓ 已保存'; st.style.color = '#22c55e'; setTimeout(function(){st.textContent='';},3000); }
        showToast(url ? '模型下载源已保存' : '已恢复默认下载源', 'success');
    }).catch(function(err) {
        showToast('保存失败：' + (err.message || err), 'error');
    });
}

// 更新设置页面OCR配置UI
function updateOCRConfigUI() {
    var bKey = document.getElementById('baiduApiKey');
    var bSec = document.getElementById('baiduSecretKey');
    var tId = document.getElementById('tencentSecretId');
    var tKey = document.getElementById('tencentSecretKey');
    var pUrl = document.getElementById('corsProxyUrl');
    var lUrl = document.getElementById('localOcrUrl');
    var mUrl = document.getElementById('modelSourceUrl');
    if (bKey && window._baiduApiKey) bKey.value = window._baiduApiKey;
    if (bSec && window._baiduSecretKey) bSec.value = window._baiduSecretKey;
    if (tId && window._tencentSecretId) tId.value = window._tencentSecretId;
    if (tKey && window._tencentSecretKey) tKey.value = window._tencentSecretKey;
    if (pUrl && _ocrProxy) pUrl.value = _ocrProxy;
    if (lUrl && _localOcrUrl) lUrl.value = _localOcrUrl;
    if (mUrl) mUrl.value = _ocrModelSource || '';
    // 显示/隐藏对应配置区域
    onOCRenginchanged();
    updateModelCacheStatus();
}

// 引擎下拉切换时联动显示API配置区域
function onOCRenginchanged() {
    var sel = document.getElementById('ocrEngineSelect');
    var bCfg = document.getElementById('baiduOcrConfig');
    var tCfg = document.getElementById('tencentOcrConfig');
    var lCfg = document.getElementById('localOcrConfig');
    var bModelCfg = document.getElementById('browserModelConfig');
    if (!sel) return;
    var v = sel.value;
    // 切换引擎时立即更新全局变量并保存到 IndexedDB
    if (v && v !== _ocrEngine) {
        _ocrEngine = v;
        updateOCREngineUI();
        saveOCREngineSetting();
        console.log('[OCR引擎] 下拉框切换引擎至: ' + v);
    }
    if (bCfg) bCfg.style.display = (v === 'baidu') ? 'block' : 'none';
    if (tCfg) tCfg.style.display = (v === 'tencent') ? 'block' : 'none';
    if (lCfg) lCfg.style.display = (v === 'local') ? 'block' : 'none';
    if (bModelCfg) {
        var show = (v === 'browser');
        bModelCfg.style.display = show ? 'block' : 'none';
        if (show) updateModelCacheStatus();
    }
}

// CORS代理管理
function setCorsProxy(url) {
    var input = document.getElementById('corsProxyUrl');
    if (input) input.value = url;
}

function saveCorsProxy() {
    var input = document.getElementById('corsProxyUrl');
    if (!input) return;
    _ocrProxy = (input.value || '').trim();
    loadOCRConfigFull().then(function(cfg) {
        cfg.corsProxy = _ocrProxy;
        _IDB.setItem('billApp_ocrConfig', JSON.stringify(cfg));
        var st = document.getElementById('corsProxyStatus');
        if (st) { st.textContent = '✓ 已保存'; st.style.color = '#22c55e'; setTimeout(function(){st.textContent='';},3000); }
        showToast(_ocrProxy ? 'CORS代理已配置' : '已取消代理（将直接请求API）', 'success');
    });
}

function toggleProxyCode() {
    var block = document.getElementById('proxyCodeBlock');
    if (block) block.style.display = block.style.display === 'none' ? 'block' : 'none';
}

// ==================== 百度OCR API ====================
// 获取百度 access_token
function getBaiduAccessToken() {
    if (_baiduAccessToken && Date.now() < _baiduTokenExpire) {
        return Promise.resolve(_baiduAccessToken);
    }
    var apiKey = window._baiduApiKey;
    var secretKey = window._baiduSecretKey;
    if (!apiKey || !secretKey) {
        return Promise.reject(new Error('百度API Key未配置，请在设置页面填写'));
    }
    var tokenUrl = 'https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=' + encodeURIComponent(apiKey) + '&client_secret=' + encodeURIComponent(secretKey);
    return _remoteFetchGET(tokenUrl).then(function(data) {
        if (data.access_token) {
            _baiduAccessToken = data.access_token;
            _baiduTokenExpire = Date.now() + (data.expires_in - 300) * 1000;
            console.log('[百度OCR] access_token 获取成功，有效期' + data.expires_in + '秒');
            return _baiduAccessToken;
        }
        throw new Error('百度token获取失败: ' + (data.error_description || JSON.stringify(data)));
    });
}

// 百度通用文字识别
function ocrBaidu(imageDataUrl) {
    var base64 = imageDataUrl.replace(/^data:image\/\w+;base64,/, '');
    return getBaiduAccessToken().then(function(token) {
        var ocrUrl = 'https://aip.baidubce.com/rest/2.0/ocr/v1/general_enhanced?access_token=' + token;
        var ocrBody = 'image=' + encodeURIComponent(base64) + '&language_type=CHN_ENG&detect_direction=true&recognize_granularity=small';
        return _remoteFetchPOST(ocrUrl, { 'Content-Type': 'application/x-www-form-urlencoded' }, ocrBody);
    }).then(function(data) {
        if (data.error_code) {
            throw new Error('百度OCR错误[' + data.error_code + ']: ' + (data.error_msg || '未知'));
        }
        var texts = [];
        if (data.words_result) {
            data.words_result.forEach(function(w) { texts.push(w.words); });
        }
        console.log('[百度OCR] 识别到' + texts.length + '行文字');
        return { text: texts.join('\n'), raw: data, engine: 'baidu' };
    });
}

// ==================== 远程请求代理工具 ====================
// 通过CORS代理发送GET请求（返回JSON）
function _remoteFetchGET(url) {
    if (_ocrProxy) {
        // 通过代理：GET /?url=ENCODED_URL
        return fetch(_ocrProxy + '?url=' + encodeURIComponent(url), { method: 'GET' })
            .then(function(r) {
                var ct = r.headers.get('content-type') || '';
                if (ct.indexOf('json') >= 0) return r.json();
                return r.text().then(function(t) {
                    try { return JSON.parse(t); } catch(e) { throw new Error('代理返回非JSON: ' + t.substr(0,100)); }
                });
            });
    }
    return fetch(url, { method: 'GET' }).then(function(r) { return r.json(); });
}

// 通过CORS代理发送POST请求（返回JSON）
function _remoteFetchPOST(url, headers, body) {
    if (_ocrProxy) {
        // Cloudflare Worker 代理协议：POST JSON { url, method, headers, body }
        var proxyOptions = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: url, method: 'POST', headers: headers, body: body })
        };
        return fetch(_ocrProxy, proxyOptions).then(function(r) {
            var ct = r.headers.get('content-type') || '';
            if (ct.indexOf('json') >= 0) return r.json();
            return r.text().then(function(t) {
                try { return JSON.parse(t); } catch(e) { throw new Error('代理返回非JSON: ' + t.substr(0,100)); }
            });
        });
    }
    return fetch(url, { method: 'POST', headers: headers, body: body }).then(function(r) { return r.json(); });
}

// ==================== 腾讯云OCR API ====================
// TC3-HMAC-SHA256 签名
function tencentSign(secretKey, date, service, stringToSign) {
    // 参考: https://cloud.tencent.com/document/api/866/33527
    var kDate = CryptoJS.HmacSHA256(date, 'TC3' + secretKey);
    var kService = CryptoJS.HmacSHA256(service, kDate);
    var kSigning = CryptoJS.HmacSHA256('tc3_request', kService);
    return CryptoJS.HmacSHA256(stringToSign, kSigning).toString();
}

// 腾讯云通用印刷体识别
function ocrTencent(imageDataUrl) {
    var secretId = window._tencentSecretId;
    var secretKey = window._tencentSecretKey;
    if (!secretId || !secretKey) {
        return Promise.reject(new Error('腾讯云密钥未配置，请在设置页面填写'));
    }
    var base64 = imageDataUrl.replace(/^data:image\/\w+;base64,/, '');

    var endpoint = 'ocr.tencentcloudapi.com';
    var service = 'ocr';
    var action = 'GeneralBasicOCR';
    var version = '2018-11-19';
    var region = 'ap-guangzhou';
    var timestamp = Math.floor(Date.now() / 1000);
    var date = new Date(timestamp * 1000).toISOString().slice(0, 10);

    var payload = JSON.stringify({
        ImageBase64: base64,
        LanguageType: 'zh'
    });

    var httpRequestMethod = 'POST';
    var canonicalUri = '/';
    var canonicalQueryString = '';
    var canonicalHeaders = 'content-type:application/json; charset=utf-8\n' +
                           'host:' + endpoint + '\n' +
                           'x-tc-action:' + action.toLowerCase() + '\n';
    var signedHeaders = 'content-type;host;x-tc-action';
    var hashedRequestPayload = CryptoJS.SHA256(payload).toString();
    var canonicalRequest = httpRequestMethod + '\n' + canonicalUri + '\n' +
                           canonicalQueryString + '\n' + canonicalHeaders + '\n' +
                           signedHeaders + '\n' + hashedRequestPayload;

    var algorithm = 'TC3-HMAC-SHA256';
    var credentialScope = date + '/' + service + '/tc3_request';
    var hashedCanonicalRequest = CryptoJS.SHA256(canonicalRequest).toString();
    var stringToSign = algorithm + '\n' + timestamp + '\n' + credentialScope + '\n' + hashedCanonicalRequest;

    var signature = tencentSign(secretKey, date, service, stringToSign);

    var authorization = algorithm + ' ' +
                        'Credential=' + secretId + '/' + credentialScope + ', ' +
                        'SignedHeaders=' + signedHeaders + ', ' +
                        'Signature=' + signature;

    return _remoteFetchPOST('https://' + endpoint, {
        'Content-Type': 'application/json; charset=utf-8',
        'Host': endpoint,
        'X-TC-Action': action,
        'X-TC-Version': version,
        'X-TC-Timestamp': timestamp.toString(),
        'X-TC-Region': region,
        'Authorization': authorization
    }, payload).then(function(data) {
        if (data.Response.Error) {
            throw new Error('腾讯云OCR错误[' + data.Response.Error.Code + ']: ' + data.Response.Error.Message);
        }
        var texts = [];
        if (data.Response.TextDetections) {
            data.Response.TextDetections.forEach(function(d) { texts.push(d.DetectedText); });
        }
        console.log('[腾讯OCR] 识别到' + texts.length + '行文字');
        return { text: texts.join('\n'), raw: data, engine: 'tencent' };
    });
}

// ==================== 统一OCR入口 ====================
// 根据当前引擎选择调用对应的OCR
// 支持CORS代理，解决浏览器跨域限制
var _ocrProxy = '';  // CORS代理地址，空则不使用

// 检测是否为CORS/网络错误
function isCORSError(err) {
    var msg = (err.message || '').toLowerCase();
    return msg.indexOf('fetch') >= 0 || msg.indexOf('network') >= 0 ||
           msg.indexOf('cors') >= 0 || msg.indexOf('failed to fetch') >= 0 ||
           msg.indexOf('networkerror') >= 0 || msg.indexOf('typeerror') >= 0;
}

// 通过代理发送请求（POST JSON）
function ocrRecognize(imageDataUrl, options) {
    options = options || {};
    var engine = _ocrEngine || 'tesseract';

    if (engine === 'baidu') {
        return ocrBaidu(imageDataUrl).then(function(result) {
            result.engine = 'baidu';
            window._ocrActualEngine = 'baidu';
            return result;
        }).catch(function(err) {
            console.warn('[OCR引擎] 百度识别失败，回退到Tesseract:', err.message);
            if (isCORSError(err)) {
                showToast('⚠️ 百度API被浏览器拦截(CORS)，请在设置中配置代理，当前回退到本地识别', 'warn', 4000);
            } else {
                showToast('⚠️ 百度识别失败(' + err.message.substr(0,30) + ')，已回退到本地识别', 'warn', 3000);
            }
            window._ocrActualEngine = 'tesseract(fallback)';
            return ocrTesseract(imageDataUrl, options);
        });
    }
    if (engine === 'tencent') {
        return ocrTencent(imageDataUrl).then(function(result) {
            result.engine = 'tencent';
            window._ocrActualEngine = 'tencent';
            return result;
        }).catch(function(err) {
            console.warn('[OCR引擎] 腾讯云识别失败，回退到Tesseract:', err.message);
            if (isCORSError(err)) {
                showToast('⚠️ 腾讯云API被浏览器拦截(CORS)，请在设置中配置代理，当前回退到本地识别', 'warn', 4000);
            } else {
                showToast('⚠️ 腾讯云识别失败(' + err.message.substr(0,30) + ')，已回退到本地识别', 'warn', 3000);
            }
            window._ocrActualEngine = 'tesseract(fallback)';
            return ocrTesseract(imageDataUrl, options);
        });
    }
    if (engine === 'local') {
        return ocrLocal(imageDataUrl).then(function(result) {
            result.engine = 'local';
            window._ocrActualEngine = 'local';
            return result;
        }).catch(function(err) {
            console.warn('[OCR引擎] 本地模型识别失败，回退到Tesseract:', err.message);
            showToast('⚠️ 本地模型连接失败(' + err.message.substr(0, 40) + ')，请确认本地服务已启动', 'warn', 4000);
            window._ocrActualEngine = 'tesseract(fallback)';
            return ocrTesseract(imageDataUrl, options);
        });
    }
    if (engine === 'browser') {
        return ocrBrowser(imageDataUrl).then(function(result) {
            result.engine = 'browser';
            window._ocrActualEngine = 'browser';
            return result;
        }).catch(function(err) {
            console.warn('[OCR引擎] 本地强模型(浏览器)识别失败，回退到Tesseract:', err.message);
            showToast('⚠️ 本地强模型加载失败：' + (err.message || '未知错误').substr(0, 90) + '，已回退到本地识别', 'warn', 6000);
            window._ocrActualEngine = 'tesseract(fallback)';
            return ocrTesseract(imageDataUrl, options);
        });
    }
    // tesseract
    window._ocrActualEngine = 'tesseract';
    return ocrTesseract(imageDataUrl, options).then(function(result) {
        result.engine = 'tesseract';
        return result;
    });
}

// ============================================================
// 🔒【锁定】ocrTesseract：本地Tesseract识别（勿改）
//   与preprocessImage配合，实现微信账单列表高精度识别
//   后续改其他格式时不要动此函数
// ============================================================
function ocrTesseract(imageDataUrl, options) {
    options = options || {};
    var lang = 'chi_sim+eng';
    var psm = options.langMode === 'line' ? Tesseract.PSM.SINGLE_LINE : Tesseract.PSM.SINGLE_BLOCK;
    // 显式指定 worker/core/lang 路径，避免默认走 cdn.jsdelivr.net
    // （国内网络常被重置 → 弹出 importScripts NetworkError）。改用 unpkg 主源。
    return Tesseract.recognize(imageDataUrl, lang, {
        workerPath: 'https://unpkg.com/tesseract.js@5.1.1/dist/worker.min.js',
        corePath:   'https://unpkg.com/tesseract.js-core@5.1.1',
        langPath:   'https://tessdata.projectnaptha.com/4.0.0',
        tessedit_pageseg_mode: psm,
        logger: options.logger || function() {}
    }).then(function(result) {
        return { text: result.data.text, raw: result, engine: 'tesseract' };
    });
}

// ============================================================
// 本地模型服务 OCR（RapidOCR 等本地服务，POST 图片到本地端点）
//   端点：window._localOcrUrl（默认 http://localhost:9001/ocr）
//   请求：multipart/form-data，字段 image = 图片文件
//   响应：{ success, text, records, engine }
//     - text：纯文本（走现有 doParse 文本解析）
//     - records：结构化账单数组（若有则直接进预览，跳过正则解析）
// ============================================================
function ocrLocal(imageDataUrl) {
    var url = (typeof _localOcrUrl !== 'undefined' && _localOcrUrl) ? _localOcrUrl : 'http://localhost:9001/ocr';
    // dataURL -> Blob，再以 multipart/form-data 上传
    return fetch(imageDataUrl).then(function(r) { return r.blob(); }).then(function(blob) {
        var fd = new FormData();
        fd.append('image', blob, 'bill.png');
        return fetch(url, { method: 'POST', body: fd });
    }).then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }).then(function(data) {
        if (data && data.success === false) throw new Error(data.error || '本地服务返回失败');
        var text = (data && data.text) ? data.text : '';
        var records = (data && Array.isArray(data.records)) ? data.records : [];
        return { text: text, records: records, raw: data, engine: 'local' };
    });
}

// 本地强模型（浏览器端 RapidOCR，无需服务器）：
//   首次使用需下载 3 个 ONNX 模型 + 字库（约 30MB）+ onnxruntime-web 运行时（约 11MB wasm），
//   下载后写入 Cache Storage：再次打开秒开，断网也能用。
//   在浏览器内完成检测/识别/账单解析，返回结构化 records，与本地模型服务(本地:9001)同款效果。
var _browserOcrEngine = null;
var _browserOcrInit = null;

// 模型文件清单（与 ocr-web/models 目录一一对应）
var _ocrModelFiles = [
    { key: 'det',   url: 'ocr-web/models/PP-OCRv6_det_small.onnx',               name: '检测模型 PP-OCRv6_det_small' },
    { key: 'rec',   url: 'ocr-web/models/PP-OCRv6_rec_small.onnx',               name: '识别模型 PP-OCRv6_rec_small' },
    { key: 'cls',   url: 'ocr-web/models/ch_ppocr_mobile_v2.0_cls_mobile.onnx', name: '方向分类模型 ch_ppocr_mobile_v2.0_cls' },
    { key: 'vocab', url: 'ocr-web/models/ppocrv6_vocab.txt',                     name: '字库 ppocrv6_vocab' }
];
var OCR_MODEL_CACHE = 'ocr-models-v1';
var OCR_MODEL_TOTAL_MB = 30.5;
// 自定义模型下载源前缀（国内镜像，如 Gitee Pages / 对象存储）。为空则用当前站点。保存于 IndexedDB。
var _ocrModelSource = '';
function _ocrModelBase(defaultBase) {
    var s = (_ocrModelSource || '').trim();
    if (!s) return defaultBase;
    if (!/\/$/.test(s)) s += '/';
    return s;
}

// 模型下载进度：有进度条就用进度条，否则用 toast
function _ocrModelProgress(text) {
    _setOcrProgressText(text);
    showToast(text, 'info', 3000);
}

function _ocrCacheApi() {
    try { return (typeof caches !== 'undefined') ? caches : null; } catch (e) { return null; }
}

// 下载单个模型文件：优先读 Cache Storage 缓存；否则流式下载（带进度），下载完写回缓存
async function _fetchModelFile(absUrl, name, onProgress) {
    // 注意：caches.open() 返回 Promise<Cache>，必须 await 之后才能用 match/put
    var cache = null;
    try {
        var cs = _ocrCacheApi();
        if (cs) cache = await cs.open(OCR_MODEL_CACHE);
    } catch (e) { cache = null; }
    if (cache) {
        try {
            var hit = await cache.match(absUrl);
            if (hit) {
                if (onProgress) onProgress(name, 0, 0, true);
                return new Uint8Array(await hit.arrayBuffer());
            }
        } catch (e) { /* 缓存不可用则忽略，走网络下载 */ }
    }
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    if (ctl) timer = setTimeout(function () { ctl.abort(); }, 180000);
    var resp;
    try {
        resp = await fetch(absUrl, ctl ? { signal: ctl.signal } : undefined);
    } catch (e) {
        if (timer) clearTimeout(timer);
        var why = (e && e.name === 'AbortError') ? '超时(180秒)'
                : (e && e.message ? e.message : '网络错误');
        var host = '';
        try { host = new URL(absUrl).host; } catch (e2) {}
        throw new Error(name + ' 下载失败：' + why + (host ? '（请确认网络/代理能访问 ' + host + '）' : ''));
    }
    if (timer) clearTimeout(timer);
    if (!resp.ok) {
        throw new Error(name + ' 下载失败：HTTP ' + resp.status +
            (resp.status === 404 ? '（模型文件没部署到线上）' : ''));
    }
    var buf;
    if (resp.body && resp.body.getReader) {
        var reader = resp.body.getReader();
        var chunks = [], received = 0, len = 0, i;
        for (;;) {
            var r = await reader.read();
            if (r.done) break;
            chunks.push(r.value);
            received += r.value.length;
            if (onProgress) onProgress(name, received, Number(resp.headers.get('content-length')) || 0, false);
        }
        for (i = 0; i < chunks.length; i++) len += chunks[i].length;
        buf = new Uint8Array(len);
        var off = 0;
        for (i = 0; i < chunks.length; i++) { buf.set(chunks[i], off); off += chunks[i].length; }
    } else {
        buf = new Uint8Array(await resp.arrayBuffer());
    }
    if (cache) {
        try {
            await cache.put(absUrl, new Response(buf, {
                headers: { 'Content-Type': resp.headers.get('content-type') || 'application/octet-stream' }
            }));
        } catch (e) {
            console.warn('[OCR模型] 写入本地缓存失败:', e && e.message);
        }
    }
    return buf;
}

// 初始化强模型：环境预检 → 下载模型（进度+缓存）→ 建推理会话
async function _initBrowserOcr(base) {
    // —— 环境预检：把「加载不到」的最常见原因直接说清楚 ——
    if (location.protocol === 'file:') {
        throw new Error('当前是 file:// 直接打开页面，浏览器禁止加载 ES 模块与模型。' +
            '请用本地服务器打开（node local-server.js）或访问线上 https://blunth206.github.io/bill-app/');
    }
    if (typeof WebAssembly === 'undefined') {
        throw new Error('浏览器不支持 WebAssembly，无法运行本地强模型');
    }
    try {
        // WASM SIMD 支持检测（onnxruntime-web 必需）
        var simdOK = WebAssembly.validate(new Uint8Array([
            0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11]));
        if (!simdOK) {
            throw new Error('浏览器不支持 WASM SIMD（onnxruntime-web 必需），请升级浏览器或改用其它识别引擎');
        }
    } catch (e) {
        if (e && /WASM SIMD/.test(e.message || '')) throw e;
    }

    // —— 1) 下载模型（带进度 + 本地缓存）——
    // 优先从自定义源（国内镜像）下载，失败自动回退当前站点，保证不会因为镜像失效而无法使用
    var modelBase = _ocrModelBase(base);
    if (modelBase !== base) console.log('[OCR模型] 使用自定义下载源:', modelBase);
    var loaded = {};
    var doneBytes = 0, lastTick = 0;
    for (var i = 0; i < _ocrModelFiles.length; i++) {
        var f = _ocrModelFiles[i];
        var abs = modelBase + f.url;
        var onProg = function (name, got, total, fromCache) {
            if (fromCache) return;
            var now = Date.now();
            if (now - lastTick < 200) return;
            lastTick = now;
            var mb = ((doneBytes + got) / 1048576).toFixed(1);
            _ocrModelProgress('🧠 正在下载本地强模型 ' + mb + '/' + OCR_MODEL_TOTAL_MB + 'MB…');
        };
        var res;
        try {
            res = await _fetchModelFile(abs, f.name, onProg);
        } catch (e) {
            if (modelBase === base) throw e; // 本来就是当前站点，没得回退
            // 自定义源失败：清掉可能写入的坏缓存，回退当前站点重试
            console.warn('[OCR模型] 自定义源下载失败，回退当前站点:', f.name, e && e.message);
            try { var cc = await caches.open(OCR_MODEL_CACHE); await cc.delete(abs); } catch (e2) {}
            res = await _fetchModelFile(base + f.url, f.name, onProg);
        }
        loaded[f.key] = res;
        doneBytes += res.byteLength;
    }

    // —— 2) 加载推理引擎脚本 ——
    var engMod, parMod;
    try {
        engMod = await import(base + 'ocr-web/rapidocr-engine.js');
        parMod = await import(base + 'ocr-web/bill-parser.js?v=5');
    } catch (e) {
        throw new Error('推理引擎脚本加载失败：' + (e && e.message ? e.message : e) +
            '（提示模块/MIME 错误通常是 file:// 打开或网络拦截）');
    }

    // —— 3) 建立推理会话（onnxruntime-web 会再取约 11MB 的 wasm 运行时）——
    _ocrModelProgress('🧠 正在初始化推理引擎（约11MB运行时）…');
    var eng = new engMod.RapidOCREngine();
    try {
        await eng.init({
            ortUrl: base + 'ocr-web/ort/ort.wasm.min.mjs',
            wasmPaths: base + 'ocr-web/ort/',
            detBytes: loaded.det,
            recBytes: loaded.rec,
            clsBytes: loaded.cls,
            vocabText: (typeof TextDecoder !== 'undefined')
                ? new TextDecoder('utf-8').decode(loaded.vocab)
                : String.fromCharCode.apply(null, loaded.vocab)
        });
    } catch (e) {
        throw new Error('推理引擎初始化失败：' + (e && e.message ? e.message : e));
    }
    return { eng: eng, parseBills: parMod.parseBills };
}

// 计算站点根目录（app.js 所在目录），用于把 ocr-web 资源拼成绝对 URL。
// ⚠️ import() 的 specifier 必须是 './'、'/' 或绝对 URL 开头；
// 写成 'ocr-web/ort/ort.wasm.min.mjs' 会被浏览器当成 npm 裸包名，
// 直接报 Failed to resolve module specifier，导致强模型永远加载失败。
function _ocrAssetBase() {
    try {
        var s = document.querySelector('script[src*="app.js"]');
        if (s && s.src) return new URL('.', s.src).href;
    } catch (e) {}
    return new URL('./', location.href).href;
}

function ocrBrowser(imageDataUrl) {
    if (!_browserOcrInit) {
        var _base = _ocrAssetBase();
        showToast('🧠 正在加载本地强模型（首次需下载约30MB模型，请稍候）…', 'info', 6000);
        var p = _initBrowserOcr(_base);
        _browserOcrInit = p;
        // 失败后清掉缓存的 promise：一次网络抖动不应让整个会话都用不了强模型
        p.catch(function () { if (_browserOcrInit === p) _browserOcrInit = null; });
    }
    return _browserOcrInit.then(function(mod) {
        _setOcrProgressText('模型已就绪，正在识别...');
        var img = new Image();
        img.src = imageDataUrl;
        return img.decode().then(function() {
            return mod.eng.recognize(img);
        }).then(function(res) {
            var records = mod.parseBills(res.text || '');
            return { text: res.text || '', records: records, raw: res, engine: 'browser' };
        });
    });
}

// ==================== 离线模型包：导入 / 导出 / 缓存状态 ====================
// 离线模型包是一个标准 zip，内含 models/*.onnx、vocab.txt、ort/*.wasm 等运行时文件。
// 导入时不经过网络，直接解压写入 Cache Storage（ocr-models-v1），key 与线上 URL 一致，
// 之后 SW 与 _fetchModelFile 都能命中缓存 → 首次识别不再需要下载 30MB。
var OCR_PACK_FILES = [
    'ocr-web/models/PP-OCRv6_det_small.onnx',
    'ocr-web/models/PP-OCRv6_rec_small.onnx',
    'ocr-web/models/ch_ppocr_mobile_v2.0_cls_mobile.onnx',
    'ocr-web/models/ppocrv6_vocab.txt',
    'ocr-web/rapidocr-engine.js',
    'ocr-web/bill-parser.js',
    'ocr-web/ort/ort.wasm.min.mjs',
    'ocr-web/ort/ort-wasm-simd-threaded.mjs',
    'ocr-web/ort/ort-wasm-simd-threaded.wasm'
];

// 读取 zip 中央目录，返回 [{name, method, csize, usize, localOff}]（轻量，不依赖第三方库）
function _zipReadCentral(dir) {
    var dv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
    var eocd = -1;
    for (var i = dir.length - 22; i >= 0 && i >= dir.length - 65557; i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到结束标记）');
    var total = dv.getUint16(eocd + 10, true);
    var cdOff = dv.getUint32(eocd + 16, true);
    var entries = [];
    var p = cdOff;
    for (var n = 0; n < total; n++) {
        if (dv.getUint32(p, true) !== 0x02014b50) break;
        var method = dv.getUint16(p + 10, true);
        var csize = dv.getUint32(p + 20, true);
        var usize = dv.getUint32(p + 24, true);
        var nameLen = dv.getUint16(p + 28, true);
        var extraLen = dv.getUint16(p + 30, true);
        var commentLen = dv.getUint16(p + 32, true);
        var localOff = dv.getUint32(p + 42, true);
        var name = '';
        for (var k = 0; k < nameLen; k++) name += String.fromCharCode(dir[p + 46 + k]);
        entries.push({ name: name, method: method, csize: csize, usize: usize, localOff: localOff });
        p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

function _zipExtractOne(dir, entry) {
    var dv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
    var lo = entry.localOff;
    if (dv.getUint32(lo, true) !== 0x04034b50) throw new Error('zip 局部头损坏: ' + entry.name);
    var nameLen = dv.getUint16(lo + 26, true);
    var extraLen = dv.getUint16(lo + 28, true);
    var dataOff = lo + 30 + nameLen + extraLen;
    var raw = dir.subarray(dataOff, dataOff + entry.csize);
    if (entry.method === 0) return Promise.resolve(raw); // stored
    if (entry.method === 8) { // deflate
        if (typeof DecompressionStream === 'undefined') {
            return Promise.reject(new Error('当前浏览器不支持解压（需较新版本 Chrome/Edge）'));
        }
        var ds = new DecompressionStream('deflate-raw');
        var blob = new Blob([raw]);
        return new Response(blob.stream().pipeThrough(ds)).arrayBuffer().then(function(ab) {
            return new Uint8Array(ab);
        });
    }
    return Promise.reject(new Error('不支持的 zip 压缩方式: ' + entry.method));
}

// 导入离线模型包：解压 zip → 写入 Cache Storage（key 用绝对 URL，与运行时一致）
async function importOfflineModelPack(file) {
    var status = document.getElementById('offlinePackStatus');
    function say(t, color) { if (status) { status.textContent = t; if (color) status.style.color = color; } }
    try {
        if (!file) throw new Error('未选择文件');
        say('正在读取离线包…', 'var(--text-secondary)');
        var buf = new Uint8Array(await file.arrayBuffer());
        var entries = _zipReadCentral(buf);
        var byName = {};
        entries.forEach(function(e) { byName[e.name.replace(/\\/g, '/')] = e; });

        // 校验：至少要有主模型和字库
        var must = ['ocr-web/models/PP-OCRv6_det_small.onnx', 'ocr-web/models/PP-OCRv6_rec_small.onnx', 'ocr-web/models/ppocrv6_vocab.txt'];
        var missing = must.filter(function(m) { return !byName[m]; });
        if (missing.length) throw new Error('离线包缺少关键文件：' + missing.join('、'));

        var base = _ocrAssetBase();
        var cs = await caches.open(OCR_MODEL_CACHE);
        var done = 0, total = OCR_PACK_FILES.length;
        for (var i = 0; i < total; i++) {
            var rel = OCR_PACK_FILES[i];
            var e = byName[rel];
            if (!e) { console.warn('[离线包] 跳过缺失文件:', rel); continue; }
            var bytes = await _zipExtractOne(buf, e);
            var mime = /\.onnx$/.test(rel) ? 'application/octet-stream'
                     : /\.wasm$/.test(rel) ? 'application/wasm'
                     : /\.txt$/.test(rel) ? 'text/plain'
                     : 'application/javascript';
            await cs.put(base + rel, new Response(bytes, { headers: { 'Content-Type': mime } }));
            // bill-parser.js 运行时以 ?v=5 带版本号加载，缓存 key 需额外写一份，否则仍会走网络
            if (/bill-parser\.js$/.test(rel)) {
                await cs.put(base + rel + '?v=5', new Response(bytes, { headers: { 'Content-Type': mime } }));
            }
            done++;
            say('正在写入缓存 ' + done + '/' + total + '…', 'var(--text-secondary)');
        }
        _browserOcrEngine = null; _browserOcrInit = null; // 强制下次重新初始化，走缓存
        say('✓ 导入成功（' + done + ' 个文件），本地强模型已可离线使用', '#22c55e');
        showToast('离线模型包导入成功！', 'success');
        updateModelCacheStatus();
    } catch (e) {
        say('✗ 导入失败：' + (e && e.message ? e.message : e), '#dc2626');
        showToast('离线包导入失败：' + (e && e.message ? e.message : e), 'error');
    }
}

// 查询本地强模型缓存状态，更新设置页徽标
async function updateModelCacheStatus() {
    var el = document.getElementById('modelCacheStatus');
    if (!el) return;
    try {
        var base = _ocrAssetBase();
        var cs = await caches.open(OCR_MODEL_CACHE);
        var det = await cs.match(base + 'ocr-web/models/PP-OCRv6_det_small.onnx');
        var rec = await cs.match(base + 'ocr-web/models/PP-OCRv6_rec_small.onnx');
        if (det && rec) {
            el.textContent = '✅ 已缓存（可离线使用）';
            el.style.color = '#22c55e';
        } else {
            el.textContent = '⚠️ 尚未缓存（首次使用需下载约 30MB）';
            el.style.color = '#f59e0b';
        }
    } catch (e) {
        el.textContent = '未知';
    }
}

// 清除本地强模型缓存（释放空间 / 重新下载）
async function clearModelCache() {
    if (!confirm('确定清除本地强模型缓存吗？\n清除后首次使用需重新下载约 30MB。')) return;
    try {
        await caches.delete(OCR_MODEL_CACHE);
        _browserOcrEngine = null; _browserOcrInit = null;
        showToast('已清除本地强模型缓存', 'success');
        updateModelCacheStatus();
    } catch (e) {
        showToast('清除失败：' + (e && e.message ? e.message : e), 'error');
    }
}

// 读取原图为 canvas（本地强模型用原图，跳过 Tesseract 二值化预处理）
// maxLong：限制最长边像素。手机截图动辄 1080×2400（260 万像素），
// 直接丢进 ONNX 检测模型会非常慢；缩到 1600 长边后速度约快 2 倍，账单文字仍清晰。
function readOriginalCanvas(file, maxLong) {
    return new Promise(function(resolve, reject) {
        var fr = new FileReader();
        fr.onload = function() {
            var img = new Image();
            img.onload = function() {
                var w = img.width, h = img.height;
                var scale = 1;
                if (maxLong && Math.max(w, h) > maxLong) scale = maxLong / Math.max(w, h);
                var canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(w * scale));
                canvas.height = Math.max(1, Math.round(h * scale));
                var ctx = canvas.getContext('2d');
                if (ctx.imageSmoothingEnabled !== undefined) {
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'high';
                }
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas);
            };
            img.onerror = function() { reject(new Error('图片解码失败')); };
            img.src = fr.result;
        };
        fr.onerror = function() { reject(new Error('文件读取失败')); };
        fr.readAsDataURL(file);
    });
}

// 根据当前引擎选择待识别图片：
// 本地模型(local) 用原图 canvas；云端百度/腾讯 走接口时自带原图；Tesseract 走对应预处理
function prepareOCRImage(file, mode) {
    if (_ocrEngine === 'browser') {
        // 浏览器端强模型：限制长边，明显提速（识别率基本不受影响）
        return readOriginalCanvas(file, 1600);
    }
    if (_ocrEngine === 'local') {
        return readOriginalCanvas(file);
    }
    if (mode === 'transfer') return preprocessImageForTransfer(file);
    return preprocessImage(file);
}

// ==================== 重新识别（切换引擎后对当前图片重新OCR） ====================
function reRecognize() {
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); }

    var file = window._currentOCRFile;
    if (!file) { showToast('没有已加载的图片', 'error'); return; }

    // 清除旧的框选和缩放
    _imageZoom = 1.0;
    clearAllBoxes();
    initBoxCanvas();

    var progressDiv = document.getElementById('ocrProgress');
    var progressText = document.getElementById('ocrProgressText');
    var engineLabels = { tesseract: 'Tesseract', baidu: '百度AI', tencent: '腾讯云', local: '本地模型', browser: '本地强模型' };
    var engine = _ocrEngine;

    // 重置实际引擎徽章，避免显示旧的失败状态
    window._ocrActualEngine = engine;
    updateOCREngineBadge();

    progressDiv.style.display = 'flex';
    _setOcrProgressText('解析识别中...');

    // 隐藏重新识别按钮
    var reBtn = document.getElementById('btnReRecognize');
    if (reBtn) reBtn.classList.remove('visible');

    // 选择预处理函数：本地模型用原图；微信转账/详情页模式用专用预处理；其余用 Tesseract 预处理
    var activeBtn = document.querySelector('.btn-ocr-engine.active');
    var useTransferPre = activeBtn && activeBtn.dataset.engine === 'wechatTransfer';
    var prepPromise = prepareOCRImage(file, useTransferPre ? 'transfer' : 'aggressive');
    prepPromise.then(function(processedCanvas) {
        var dataUrl = processedCanvas.toDataURL('image/png');

        ocrRecognize(dataUrl, {
            logger: function(info) {
                if (info.status === 'recognizing text') {
                    var pct = Math.round(info.progress * 100);
                    _setOcrProgressText('正在识别... ' + pct + '%');
                }
            }
        }).then(function(result) {
            if (!window._ocrBatchMode) progressDiv.style.display = 'none';
            window._ocrLastText = result.text;
            parseOCRText(result.text, userId);
        }).catch(function(err) {
            progressDiv.style.display = 'none';
            showToast('识别失败：' + err.message, 'error');
        }).then(function() {
            resetOCREngineToDefault();
        });
    }).catch(function(err) {
        progressDiv.style.display = 'none';
        showToast('图片处理失败：' + err.message, 'error');
        resetOCREngineToDefault();
    });
}

function processImageOCR(file) {
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); }

    // 批量模式：锁定本次运行自己的上下文（后面所有完成回调只认它，避免串图）
    var _bc = window._ocrBatchCtx || null;

    // 重置学习修正信息
    window._ocrCorrectionInfo = null;

    // 新图上传时自动清除旧的框选和缩放，隐藏重新识别按钮
    window._currentOCRFile = file;
    _imageZoom = 1.0;
    clearAllBoxes();
    var reBtn = document.getElementById('btnReRecognize');
    if (reBtn) reBtn.classList.remove('visible');

    // 单图模式：把原始图片留一份给「逐张核对」，左边要显示原图
    if (!window._ocrBatchMode) {
        window._rvVerified = {};   // 新图 = 新的核对进度
        var _rvPendingKey = 'single_' + Date.now();
        window._pendingImgForPreview = { key: _rvPendingKey, img: '' };
        try {
            var _rvReader = new FileReader();
            _rvReader.onload = function(ev) {
                var _dataUrl = ev.target.result;
                window._singleImgCache = { key: _rvPendingKey, img: _dataUrl };
                if (window._pendingImgForPreview && window._pendingImgForPreview.key === _rvPendingKey) {
                    window._pendingImgForPreview.img = _dataUrl;
                }
                // 预览若已先渲染出来，补挂原图（异步竞态兜底）
                (window._previewBills || []).forEach(function(b) {
                    if (b && b._batchImgKey === _rvPendingKey && !b._srcImg) b._srcImg = _dataUrl;
                });
            };
            _rvReader.readAsDataURL(file);
        } catch (e) { console.warn('[核对] 读取原图失败', e); }
    }

    // 显示图片预览（批量模式跳过单图调试预览）
    if (!window._ocrBatchMode) {
        var previewDiv = document.getElementById('imagePreview');
        var previewImg = document.getElementById('previewImage');
        previewImg.onload = function() {
            initBoxCanvas();
        };
        previewImg.src = URL.createObjectURL(file);
        previewDiv.style.display = 'block';
    }

    // 显示进度（批量模式由 startBatchOCR 统一管理进度条）
    var progressDiv = document.getElementById('ocrProgress');
    var progressText = document.getElementById('ocrProgressText');
    if (!window._ocrBatchMode) {
        progressDiv.style.display = 'flex';
        var engineLabels = { tesseract: 'Tesseract', baidu: '百度AI', tencent: '腾讯云', local: '本地模型', browser: '本地强模型' };
        progressText.textContent = '解析识别中...';
    }

    // 第一关：先用温和预处理判断图片模式
    // 温和预处理（preprocessImageForTransfer）不破坏任何图片结构，
    // 既能识别微信转账详情页的大字号标题/金额，也能识别账单列表
    prepareOCRImage(file, 'transfer').then(function(processedCanvas) {
        var dataUrl = processedCanvas.toDataURL('image/png');

        // 统一OCR接口（自动根据引擎选择）
        return ocrRecognize(dataUrl, {
            logger: function(info) {
                if (info.status === 'recognizing text') {
                    var pct = Math.round(info.progress * 100);
                    _setOcrProgressText('正在识别... ' + pct + '%');
                }
            }
        }).then(function(result) {
            if (!window._ocrBatchMode) progressDiv.style.display = 'none';
            var text = result.text;
            // 保存原始OCR文本供学习功能使用
            window._ocrLastText = text;

            // 第一关：判断图片模式
            var mode = detectImageModeFromText(text);
            window._detectedImageMode = mode;
            console.log('[模式预判] 检测到图片模式:', mode);

            // 若有结构化账单（本地模型直接返回 records），直接进预览
            if (result.records && result.records.length) {
                window._ocrLastText = text;
                return applyLocalRecords(result.records, userId, mode);
            }

            // 第二关：根据模式选择解析
            if (mode === 'wechatBill') {
                // 微信账单列表：Tesseract 用激进预处理重新识别，提升精度；本地模型/浏览器强模型一次识别即可
                if (_ocrEngine === 'local' || _ocrEngine === 'browser') {
                    return parseOCRText(text, userId, mode);
                }
                return preprocessImage(file).then(function(processed2) {
                    var dataUrl2 = processed2.toDataURL('image/png');
                    if (!window._ocrBatchMode) {
                        progressDiv.style.display = 'flex';
                        progressText.textContent = '检测到微信账单列表，正在精细识别...';
                    }
                    return ocrRecognize(dataUrl2, {}).then(function(result2) {
                        if (!window._ocrBatchMode) progressDiv.style.display = 'none';
                        window._ocrLastText = result2.text;
                        return parseOCRText(result2.text, userId, mode);
                    });
                });
            } else if (mode === 'wechatTransfer' || mode === 'singlePayment') {
                // 微信转账/单笔支付：用温和预处理的结果直接解析
                return parseOCRText(text, userId, mode);
            } else {
                // 未知模式：尝试用现有解析
                return parseOCRText(text, userId, mode);
            }
        }).catch(function(err) {
            if (!window._ocrBatchMode) progressDiv.style.display = 'none';
            showToast('OCR识别失败：' + err.message, 'error');
            // 通知批量调度：本张图片识别失败，放行继续下一张
            _finishBatchImage(_bc);
        }).then(function() {
            // 识别完成后自动恢复为默认引擎 Tesseract（批量模式整体结束后统一恢复）
            if (!window._ocrBatchMode) resetOCREngineToDefault();
            // 通知批量调度：本张图片处理完成
            _finishBatchImage(_bc);
        });
    }).catch(function(err) {
        if (!window._ocrBatchMode) progressDiv.style.display = 'none';
        showToast('图片处理失败：' + err.message, 'error');
        // 通知批量调度：本张图片处理完成（失败也要放行，继续下一张）
        _finishBatchImage(_bc);
    });
}

// ============================================================
// ✨【新增】detectImageModeFromText：根据OCR文本判断图片模式（纯文本判断，无网络）
//   返回：'wechatBill' | 'wechatTransfer' | 'singlePayment' | 'unknown'
// ============================================================
function detectImageModeFromText(text) {
    var txt = text || '';
    var tns = txt.replace(/\s+/g, '');

    // 微信账单列表特征：多条带符号金额 + 转账/扫码前缀
    var billCount = (txt.match(/[+-]\s*[\d,]+\.\d{2}/g) || []).length;
    var hasBillPrefix = /转账[-—]?来自|转账[-—]?转?给|扫.*?付款[-—]?给|二.*?码收款[-—]?来自/.test(tns);
    var hasBillListKeyword = /全部账单|交易|收支统计|账单明细|收款时间|付款时间/.test(tns);
    if (billCount >= 3 && (hasBillPrefix || hasBillListKeyword)) {
        return 'wechatBill';
    }

    // 微信单笔转账/支付详情页特征：当前状态 + 详情字段
    if (/当前状态/.test(tns) && /收款方备注|付款方留言|转账时间|转账户号|转账说明/.test(tns)) {
        return 'wechatTransfer';
    }

    // 单笔支付：支付成功 + 付款金额
    if (/支付成功|付款成功|已支付/.test(tns) && /付款金额|支付金额|¥|￥|交易金额/.test(tns)) {
        return 'singlePayment';
    }

    return 'unknown';
}

// ============================================================
// ✨【新增】detectImageMode：图片模式预判（第一关）
//   在OCR前，用温和预处理快速识别图片属于哪种模式
//   避免"激进预处理破坏微信转账图"的问题
//   返回：'wechatBill' | 'wechatTransfer' | 'singlePayment' | 'unknown'
// ============================================================
function detectImageMode(file) {
    return preprocessImageForTransfer(file).then(function(canvas) {
        var dataUrl = canvas.toDataURL('image/png');
        return ocrRecognize(dataUrl, {}).then(function(result) {
            var text = result.text || '';
            var tns = text.replace(/\s+/g, '');
            var type = 'unknown';

            // 微信账单列表特征：多条"转账-来自/转给" + 多个金额
            var billCount = (text.match(/[+-]\s*[\d,]+\.\d{2}/g) || []).length;
            var hasBillPrefix = /转账[-—]?来自|转账[-—]?转?给|扫.*?付款[-—]?给|二.*?码收款[-—]?来自/.test(tns);
            var hasBillListKeyword = /全部账单|交易|收支统计|账单明细/.test(tns);
            if (billCount >= 3 && (hasBillPrefix || hasBillListKeyword)) {
                type = 'wechatBill';
            }
            // 微信单笔转账/支付详情页特征：当前状态+详情字段（收款方备注/付款方留言/转账时间）
            else if (/当前状态/.test(tns) && /收款方备注|付款方留言|转账时间|转账户号|转账说明/.test(tns)) {
                type = 'wechatTransfer';
            }
            // 单笔支付：支付成功 + 付款金额
            else if (/支付成功|付款成功|已支付/.test(tns) && /付款金额|支付金额|¥|￥/.test(tns)) {
                type = 'singlePayment';
            }
            return type;
        });
    });
}

// ==================== 截图类型检测 ====================
// 根据OCR文本特征自动判断截图类型，优先级从高到低
// 关键：Tesseract 常在中文间插入空格，需先归一化再匹配关键词
function detectScreenshotType(text, lines) {
    var txt = text || '';
    // 去除所有空格，用于中文关键词匹配
    var tns = txt.replace(/\s+/g, '');
    var features = {};

    // 微信账单列表：必须有"全部账单"/"查找交易"/"收支统计"等特有字段
    features.wechatBill = (
        /全部账单|查找交易|收支统计/.test(tns) ||
        /微信账单/.test(tns)
    );
    // 微信账单列表的强特征：多行有 +¥ 或 -¥ 形式（排除账户明细）
    if (!features.wechatBill) {
        var isBalanceDetail = /尾号/.test(tns) && !/微信/.test(tns);
        if (!isBalanceDetail) {
            var plusMinusCount = 0;
            for (var j = 0; j < lines.length; j++) {
                if (/[+-]\s*¥?\d/.test(lines[j])) plusMinusCount++;
            }
            features.wechatBill = plusMinusCount >= 2 && /微信|转账|消费|商户/.test(tns);
        }
    }

    // 支付宝账单列表特征
    features.alipayBill = (
        /支付宝/.test(tns) && (
            /账单|交易记录|收支明细/.test(tns) ||
            /20\d{2}\s*年\s*\d{1,2}\s*月/.test(txt) ||
            /支出\s*\d|收入\s*\d/.test(txt)
        )
    );
    // 支付宝多行+/-金额 + 显式标题
    if (!features.alipayBill) {
        var aliCount = 0;
        for (var k = 0; k < lines.length; k++) {
            if (/[+-]\s*¥?\d/.test(lines[k])) aliCount++;
        }
        features.alipayBill = aliCount >= 2 && /支付宝/.test(tns);
    }
    // 兜底：支付宝账单列表模式（无"支付宝"标题时，通过列表结构识别）
    if (!features.alipayBill && !features.wechatBill) {
        var aliCategoryCount = 0, aliDateTimeCount = 0, aliSignedAmountCount = 0;
        for (var k = 0; k < lines.length; k++) {
            var lineK = lines[k];
            if (/家居家装|餐饮美食|交通出行|购物消费|休闲娱乐|教育培训|医疗健康|生活缴费|通讯服务|服饰美容|运动健身|酒店旅游|其他/.test(lineK)) aliCategoryCount++;
            if (/\d{2}-\d{2}\s+\d{2}:\d{2}/.test(lineK)) aliDateTimeCount++;
            if (/[+-]\s*[¥￥]?\s*[\d,]+\.\d{2}/.test(lineK)) aliSignedAmountCount++;
        }
        // 至少2个带符号金额 + 至少1个分类标签 + 至少1个日期时间 = 支付宝账单列表
        if (aliSignedAmountCount >= 2 && aliCategoryCount >= 1 && aliDateTimeCount >= 1) {
            features.alipayBill = true;
        }
    }

    // 微信单笔转账/收款截图：转账-来自、转账-转给、扫二维码付款-给、二维码收款-来自、微信转账详情
    // 注意："对方已收钱"、"已退款"、"扫码付款"都属于微信支付/转账详情页特征
    features.wechatTransfer = (
        /转账[-—]?来自/.test(tns) ||
        /转账[-—]?转?给/.test(tns) ||
        /扫.*?付款[-—]?给/.test(tns) ||
        /二.*?码收款[-—]?来自/.test(tns) ||
        (/微信转账/.test(tns) && /转账时间|收款时间|已转入零钱通/.test(tns)) ||
        (/已转入零钱通|已收款|已到账/.test(tns) && /[+-]\s*[\d,]+\.\d{2}/.test(txt)) ||
        (/对方已收钱|已收钱/.test(tns) && /微信转账/.test(tns)) ||
        (/当前状态/.test(tns) && /收款方备注|付款方留言|转账时间|转账户号/.test(tns))
    );

    // 单笔支付/收款详情：支付成功、付款金额等
    features.singlePayment = (
        /支付成功|付款成功|转账成功|交易成功/.test(tns) ||
        /付款金额|支付金额|交易金额|转账金额/.test(tns) ||
        (/付款方|收款方|对方/.test(tns) && /金额/.test(tns)) ||
        (/向.*转账|给.*转账/.test(tns) && extractAmountCount(tns) >= 1)
    );

    // 银行流水/账户明细特征：包含"银行"关键词，或包含"余额"+"尾号"+多行加减金额
    features.bankStatement = (
        /银行/.test(tns) && (
            /流水|交易明细|账户明细/.test(tns) ||
            /账号|卡号/.test(tns) ||
            /借方|贷方/.test(tns) ||
            /余额/.test(tns)
        )
    );
    // 微信/支付宝/第三方账户明细：带余额或尾号 + 多行加减金额
    if (!features.bankStatement) {
        var hasBalanceOrTail = /余额/.test(tns) || /尾号/.test(tns);
        var multiSignAmounts = 0;
        for (var b = 0; b < lines.length; b++) {
            var lb = lines[b].trim();
            if (/尾号/.test(lb)) continue;
            if (/[+-]\s*[¥￥]?\s*[\d,]+\.\d{2}/.test(lb)) multiSignAmounts++;
            else if (/[¥￥]\s*[\d,]+\.\d{2}/.test(lb)) multiSignAmounts++;
        }
        features.bankStatement = hasBalanceOrTail && multiSignAmounts >= 2;
    }

    // 客户付款截图特征
    features.customerPayment = (
        /付款/.test(tns) && /收款/.test(tns) && (
            /户名|姓名|账户|卡号/.test(tns) ||
            /到账|成功|已转/.test(tns)
        )
    );

    // 输出特征检测结果到控制台（方便调试点问题）
    console.log('[OCR检测] 特征匹配结果:', JSON.stringify({
        wechatBill: features.wechatBill,
        alipayBill: features.alipayBill,
        bankStatement: features.bankStatement,
        wechatTransfer: features.wechatTransfer,
        singlePayment: features.singlePayment,
        customerPayment: features.customerPayment,
        generic: true
    }));

    // 判断优先级：账单列表 > 银行流水 > 微信单笔转账 > 单笔支付 > 客户付款 > 通用
    if (features.wechatBill) return 'wechatBill';
    if (features.alipayBill) return 'alipayBill';
    if (features.bankStatement) return 'bankStatement';
    if (features.wechatTransfer) return 'wechatTransfer';
    if (features.singlePayment) return 'singlePayment';
    if (features.customerPayment) return 'customerPayment';
    return 'generic';
}

// 统计文本中可识别的金额数量
function extractAmountCount(text) {
    var matches = text.match(/[¥￥]\s*[\d,]+(?:\.\d{1,2})?/g) || [];
    matches = matches.concat(text.match(/\d[\d,]*\.\d{2}/g) || []);
    return matches.length;
}

// 将 OCR 误识别的金额字符串归一化为标准数字
// 例如：4.068.94 (OCR 把千分位逗号识别成点) → 4068.94
//       Y8,.461.07 (OCR 混用符号) → 8461.07
function normalizeOcrAmount(amountStr) {
    if (!amountStr) return '';
    var s = amountStr.replace(/[¥￥Y\s]/g, '').replace(/,/g, '');
    var dots = s.match(/\./g);
    if (dots && dots.length >= 2) {
        var parts = s.split('.');
        var decimal = parts.pop();
        var integer = parts.join('');
        return integer + '.' + decimal;
    }
    return s;
}

// ==================== 各类型独立解析器 ====================

// ============================================================
// 收支方向统一判定（微信/支付宝/Tesseract/本地强模型 共用同一套规则）
//   1) 账单上带负号的金额一定是支出；带正号的是收入
//   2) 金额无符号（OCR 把负号/正号丢了）时按备注语义兜底
//   3) 「手续费 / 服务费」一律支出——信用卡、贷款、分期的手续费只可能是支出，
//      绝不可能是收入
//   4) 都判断不出时：无符号金额基本都是收入
// ============================================================
// 注意：「手续费 / 服务费」不在这里，由 decideBillType 第 1 步单独判定（要区分是否同时含收入语义）
var BILL_EXPENSE_HINTS = ['转给', '付款', '支付', '扫码', '消费', '购买',
  '取现', '提现', '还款', '充值', '缴费', '交费', '扣款', '扣除', '支出', '发出红包', '借方'];
var BILL_INCOME_HINTS = ['收款', '收到', '转入', '退款', '红包', '入账', '工资', '利息',
  '报销', '返现', '来自', '收入', '收款码', '贷方', '存入'];

function decideBillType(sign, note, forced) {
  if (forced === '收入' || forced === '支出') return forced;
  var n = String(note || '');
  // 1) 手续费 / 服务费无条件支出
  //    （若备注里同时出现收入语义词，说明这行其实是一条收款，交给下面的规则判断）
  if (n.indexOf('手续费') >= 0 || n.indexOf('服务费') >= 0) {
    var hasIncomeWord = false;
    for (var f = 0; f < BILL_INCOME_HINTS.length; f++) {
      if (n.indexOf(BILL_INCOME_HINTS[f]) >= 0) { hasIncomeWord = true; break; }
    }
    if (!hasIncomeWord) return '支出';
  }
  // 2) 符号优先
  if (sign === '-') return '支出';
  if (sign === '+') return '收入';
  // 3) 无符号 → 备注语义兜底
  for (var i = 0; i < BILL_EXPENSE_HINTS.length; i++) {
    if (n.indexOf(BILL_EXPENSE_HINTS[i]) >= 0) return '支出';
  }
  for (var j = 0; j < BILL_INCOME_HINTS.length; j++) {
    if (n.indexOf(BILL_INCOME_HINTS[j]) >= 0) return '收入';
  }
  // 4) 兜底：无符号金额基本都是收入
  return '收入';
}

// ============================================================
// 🔒【锁定】parseWeChatBill：微信账单列表解析（勿改，已精调）
//   - 向上追溯找日期行（日期在交易行上方）
//   - 移除行内日期/时间避免误判金额
//   - try-catch单行保护
//   后续改其他格式时不要动此函数
// ============================================================
function parseWeChatBill(lines, today, currentYear) {
    var bills = [];
    if (!lines || !Array.isArray(lines)) return bills;
    // 找到表头位置
    var headerEnd = -1;
    for (var i = 0; i < lines.length; i++) {
        if (/全部账单|查找交易|收支统计|账单/.test(lines[i]) || /20\d{2,5}\s*年\s*\d{1,2}\s*月/.test(lines[i])) {
            headerEnd = Math.max(headerEnd, i);
        }
    }

    for (var i = headerEnd + 1; i < lines.length; i++) {
        try {
            var line = lines[i].trim();
            if (!line || line.length < 3) continue;

            // Tesseract 常把负号识别成波浪号，先还原
            line = line.replace(/~(?=\s*\d)/g, '-');

        // 跳过顶部汇总行（灰底部分：年月标题 + 支出/收入合计）
        if (/支出.*收入|收入.*支出/.test(line)) continue;
        if (/20\d{2,5}\s*年\s*\d{1,2}\s*月/.test(line) && /[支出收入]/.test(line)) continue;
        if (/^\s*(?:收入|支出|又出|收文|收人|支也|支人|支田)[^\d]*\d/.test(line)) continue;
        if (/收入\s*[¥￥]\s*[\d,]+\.\d{2}/.test(line) && !/[+-]/.test(line)) continue;
        if (/支出\s*[¥￥]\s*[\d,]+\.\d{2}/.test(line) && !/[+-]/.test(line)) continue;

        // 跳过纯噪声行
        if (!/[\u4e00-\u9fa5]/.test(line) && !/转/.test(line) && !/[+-]\s*[\d\s,]+(?:\.\d{1,2})?/.test(line)) continue;

        // 移除行内的日期和时间，避免被误认为金额
        var lineNoDate = line
            .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, '')     // 2026-08-10
            .replace(/\d{1,2}\s*月\s*\d{1,2}\s*日?/g, '')      // 8月6日 / 8月 6日
            .replace(/\d{1,2}[-/.]\d{1,2}\s+\d{2}:\d{2}/g, '') // 08-08 10:11
            .replace(/\b\d{1,2}:\d{2}\b/g, '')                 // 10:30
            .replace(/\d{4}\s*年\s*\d{1,2}\s*月/g, '')         // 2026年8月
            .trim();

        // 使用行内最后一个金额作为交易金额
        var amounts = lineNoDate.match(/[+-]?\s*[\d\s,]+(?:\.\d{1,2})?/g);
        if (!amounts || amounts.length === 0) continue;

        var lastAmountStr = amounts[amounts.length - 1].replace(/\s/g, '');
        var amt = parseFloat(lastAmountStr);
        if (isNaN(amt) || Math.abs(amt) < 0.01) continue;

        // 提取备注：最后一个金额前面的内容（在lineNoDate里找位置）
        var lastAmountStr_noSpace = amounts[amounts.length - 1];
        var lastAmountIdx = lineNoDate.lastIndexOf(lastAmountStr_noSpace);
        var note = lastAmountIdx > 0 ? lineNoDate.substring(0, lastAmountIdx) : lineNoDate;
        note = note.replace(/[.,·]+/g, '')
            .replace(/[，,]/g, '')
            .replace(/\s+/g, '')
            .trim();
        if (!note || !/[\u4e00-\u9fa5]/.test(note)) note = 'OCR识别';

        // 类型判断（统一规则 decideBillType）：
        //   '-金额'一定是支出，'+金额'是收入；无符号时按备注语义兜底；
        //   「手续费」一律支出（信用卡手续费不可能是收入）
        var type = decideBillType(
            lastAmountStr.indexOf('+') !== -1 ? '+' : (lastAmountStr.indexOf('-') !== -1 ? '-' : ''),
            note
        );

        // 日期解析：微信账单列表日期通常在交易行上方（独立日期行），或行内
        var date = today;
        // 1) 先查当前行是否含日期
        var parsedDate = parseDateStr(line);
        if (parsedDate) {
            date = parsedDate;
        } else {
            // 2) 向上追溯找最近的日期行（日期在交易行上方）
            for (var k = i - 1; k >= 0; k--) {
                if (k >= lines.length) break;
                if (k < headerEnd + 1 && headerEnd >= 0) break;
                var prevLine = lines[k];
                if (!prevLine) continue;
                prevLine = prevLine.trim();
                if (!prevLine) continue;
                // 如果遇到另一条交易行（含金额）就停止，避免跨交易块误匹配
                if (/[+-]\s*[\d\s,]+\.\d{2}/.test(prevLine) && k !== i - 1) break;
                parsedDate = parseDateStr(prevLine);
                if (parsedDate) { date = parsedDate; break; }
                // 只向上看3行，避免匹配到很远的日期
                if (i - k > 3) break;
            }
        }

        bills.push({
            date: date, type: type, amount: Math.abs(amt), note: note
        });
        } catch(e) {
            console.warn('[parseWeChatBill] 跳过异常行:', lines[i] && lines[i].substring(0, 30), '| 错误:', e.message);
        }
    }
    return bills;
}

// ============================================================
// 无效信息判定：备注是解析器的占位默认值，说明这一行根本没识别到真实交易内容
// （典型表现：把界面按钮文字 / 零散数字当成一条账单，如 "OCR识别" + 孤立金额 60）
// ============================================================
var NOISE_NOTE_VALUES = ['OCR识别', '框选识别', '账户明细', '银行交易', '识别', '未知', '无效', '无'];
function isNoiseBill(b) {
    if (!b) return true;
    var note = String(b.note || '').replace(/\s+/g, '');
    if (!note) return true;
    if (NOISE_NOTE_VALUES.indexOf(note) !== -1) return true;
    if (/ocr识别/i.test(note)) return true;
    // 备注里只有数字/货币符号/运算符，也是误识别产物
    if (/^[0-9.,¥￥$+\-*/]+$/.test(note)) return true;
    return false;
}

// 解析器2：支付宝账单列表
function parseAlipayBill(lines, today, currentYear) {
    var bills = [];
    // 支付宝账单格式类似微信，每行通常包含 日期+备注+金额（或+/−金额）
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line || line.length < 3) continue;

        // 跳过页眉/汇总行
        if (/支付宝|账单|收支明细|总计|合计/.test(line) && !/\d/.test(line)) continue;
        if (/20\d{2}\s*年\s*\d{1,2}\s*月/.test(line) && /[支出收入]/.test(line)) continue;

        // 还原OCR错误
        line = line.replace(/~(?=\s*\d)/g, '-');

        // 先移除日期/时间，避免把日期分隔符"-"或时间中的数字误识别为金额
        var lineForAmount = line
            .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, '')
            .replace(/\d{1,2}-\d{1,2}\s+\d{2}:\d{2}/g, '')
            .replace(/\d{1,2}[月\-/]\d{1,2}/g, '')
            .replace(/\d{1,2}:\d{2}/g, '')
            .trim();

        // 提取金额：查找 ¥xxx.xx 或 +/-xxx.xx 或 纯数字.xx
        var amt = null;
        var type = '支出';

        // 先找带符号的金额（+收入/-支出）
        var signedMatch = lineForAmount.match(/([+-])\s*[¥￥]?\s*([\d,]+(?:\.\d{1,2})?)/);
        if (signedMatch) {
            amt = parseFloat(signedMatch[2].replace(/,/g, ''));
            type = signedMatch[1] === '+' ? '收入' : '支出';
        } else {
            // 没有符号，找 ¥金额
            var yuanMatch = lineForAmount.match(/[¥￥]\s*([\d,]+(?:\.\d{1,2})?)/);
            if (yuanMatch) {
                amt = parseFloat(yuanMatch[1].replace(/,/g, ''));
                type = decideBillType('', lineForAmount);
            } else {
                // 最后尝试纯数字金额（至少x.xx格式）
                var numMatch = lineForAmount.match(/([\d,]+\.\d{2})/);
                if (numMatch) {
                    amt = parseFloat(numMatch[1].replace(/,/g, ''));
                    type = decideBillType('', lineForAmount);
                }
            }
        }

        if (!amt || isNaN(amt) || Math.abs(amt) < 0.01) continue;

        // 提取日期（当前行、上一行、后续2行都检查，适配"商家+金额/分类/日期"的列表结构）
        var date = today;
        var dateSources = [];
        if (i > 0) dateSources.push(lines[i - 1]);
        dateSources.push(line);
        if (i + 1 < lines.length) dateSources.push(lines[i + 1]);
        if (i + 2 < lines.length) dateSources.push(lines[i + 2]);
        for (var d = 0; d < dateSources.length; d++) {
            var parsedDate = parseDateStr(dateSources[d]);
            if (parsedDate) { date = parsedDate; break; }
        }


        // 提取备注：去掉日期和金额后的内容（从原始行提取，保留商家名）
        var note = line
            .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, '')
            .replace(/\d{1,2}-\d{1,2}\s+\d{2}:\d{2}/g, '')
            .replace(/\d{1,2}[月\-/]\d{1,2}/g, '')
            .replace(/\d{1,2}:\d{2}/g, '')
            .replace(/[¥￥]\s*[\d,]+(?:\.\d{1,2})?/g, '')
            .replace(/[+-]\s*[\d,]+(?:\.\d{1,2})?/g, '')
            .replace(/[\d,]+\.\d{2}/g, '')
            .replace(/收入|支出/g, '')
            .replace(/[,，·]/g, '')
            .trim();
        if (!note || note.length < 2) note = 'OCR识别';

        bills.push({
            date: date, type: type, amount: Math.abs(amt), note: note
        });
    }
    return bills;
}


// 解析器3：银行流水/账户明细（支持传统银行流水、微信/支付宝零钱明细等）
function parseBankStatement(lines, today, currentYear) {
    var bills = [];
    if (!lines || lines.length === 0) return bills;

    // 步骤1：收集所有"金额行"索引（排除余额/尾号行，¥可缺失）
    var amountLineIndices = [];
    for (var i = 0; i < lines.length; i++) {
        var l = lines[i].trim();
        if (!l) continue;
        if (/余额/.test(l) || /尾号/.test(l)) continue;
        // 过滤收方/付方/纯金额行（OCR可能把余额拆成独立行）
        if (/^(收|付)\s*方/.test(l)) continue;
        if (/^[¥￥]\s*[\d,]+\.\d{2}$/.test(l)) continue;
        if (/^[收付]\s*方\s*\d+/.test(l)) continue;
        if (/[+-]\s*[¥￥]?\s*[\d,]+\.\d{2}/.test(l)) {
            amountLineIndices.push(i);
        } else if (/[¥￥]\s*[\d,]+\.\d{2}/.test(l)) {
            var stripped = l.replace(/[¥￥]\s*[\d,]+\.\d{2}/g, '').replace(/\s+/g, '').trim();
            if (stripped.length >= 2 && /[\u4e00-\u9fa5a-zA-Z]/.test(stripped)) {
                amountLineIndices.push(i);
            }
        }
    }

    // 步骤2：没有金额行则兜底，按老逻辑逐行解析
    if (amountLineIndices.length === 0) {
        return parseBankStatementLegacy(lines, today, currentYear);
    }

    // 步骤3：以每个金额行为锚点，向上/向下取窗口内内容组成交易块
    for (var a = 0; a < amountLineIndices.length; a++) {
        var idx = amountLineIndices[a];
        var start = Math.max(0, idx - 2); // 向上最多2行
        var end = Math.min(lines.length, idx + 5); // 向下最多4行（不含边界）
        var block = [];
        for (var k = start; k < end; k++) {
            block.push(lines[k].trim());
        }
        var amountLine = lines[idx].trim(); // 真正的金额行
        var amountBlockIdx = idx - start; // 金额行在 block 中的索引

        // 提取金额和类型
        var amt = null;
        var type = '支出';
        var signMatch = amountLine.match(/([+-])\s*[¥￥Y]?\s*([\d\s.,]+\.\d{2})/);
        if (signMatch) {
            amt = parseFloat(normalizeOcrAmount(signMatch[2]));
            type = signMatch[1] === '+' ? '收入' : '支出';
        } else {
            var yuanMatch = amountLine.match(/[¥￥Y]?\s*([\d\s.,]+\.\d{2})/);
            if (yuanMatch) {
                amt = parseFloat(normalizeOcrAmount(yuanMatch[1]));
                type = decideBillType('', amountLine);
            }
        }
        if (!amt || isNaN(amt) || Math.abs(amt) < 0.01) continue;

        // 提取日期：优先在金额行之后查找，找不到再向前找
        var date = today;
        var dateFound = false;
        // 先向后找
        for (var l = amountBlockIdx; l < block.length; l++) {
            var line = block[l];
            var m1 = line.match(/(\d{1,2})[-/.](\d{1,2})\s+\d{1,2}:\d{2}/);
            if (m1) {
                date = currentYear + '-' + m1[1].padStart(2, '0') + '-' + m1[2].padStart(2, '0');
                dateFound = true; break;
            }
            m1 = line.match(/(\d{1,2})[-/.](\d{1,2})/);
            if (m1 && !/\d{1,2}:\d{2}/.test(line)) {
                if (!/[\d,]+\.\d{2}/.test(line)) {
                    date = currentYear + '-' + m1[1].padStart(2, '0') + '-' + m1[2].padStart(2, '0');
                    dateFound = true; break;
                }
            }
            m1 = line.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
            if (m1) {
                date = m1[1] + '-' + m1[2].padStart(2, '0') + '-' + m1[3].padStart(2, '0');
                dateFound = true; break;
            }
        }
        // 向后找不到再向前找
        if (!dateFound) {
            for (var l = amountBlockIdx - 1; l >= 0; l--) {
                var line = block[l];
                var m1 = line.match(/(\d{1,2})[-/.](\d{1,2})\s+\d{1,2}:\d{2}/);
                if (m1) {
                    date = currentYear + '-' + m1[1].padStart(2, '0') + '-' + m1[2].padStart(2, '0');
                    dateFound = true; break;
                }
                m1 = line.match(/(\d{1,2})[-/.](\d{1,2})/);
                if (m1 && !/\d{1,2}:\d{2}/.test(line)) {
                    if (!/[\d,]+\.\d{2}/.test(line)) {
                        date = currentYear + '-' + m1[1].padStart(2, '0') + '-' + m1[2].padStart(2, '0');
                        dateFound = true; break;
                    }
                }
                m1 = line.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
                if (m1) {
                    date = m1[1] + '-' + m1[2].padStart(2, '0') + '-' + m1[3].padStart(2, '0');
                    dateFound = true; break;
                }
            }
        }

        // 辅助行判断（跳过余额、尾号、时间、纯金额、纯数字等）
        function isAuxiliaryLine(line) {
            if (!line) return true;
            if (/^\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}$/.test(line)) return true;
            if (/^\d{1,2}:\d{2}$/.test(line)) return true;
            if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(line)) return true;
            if (/^[\d\s.,\-:/]+$/.test(line)) return true;
            if (!/[\u4e00-\u9fa5]/.test(line) && !/[a-zA-Z]/.test(line) && /\d/.test(line)) return true;
            if (/余额/.test(line)) return true;
            if (/尾号/.test(line)) return true;
            if (/^[\d\s.,]*$/.test(line)) return true;
            // 含金额格式的行（如 ¥22,080.98、+ 1,345.68）视为辅助行，不参与备注提取
            if (/[\d,]+\.\d{2}/.test(line)) return true;
            return false;
        }

        // 提取备注：金额行之前最近的中文行作为标题，之后最近的中文行作为副标题
        var title = '';
        for (var l = amountBlockIdx - 1; l >= 0; l--) {
            var line = block[l].trim();
            if (!isAuxiliaryLine(line)) {
                title = line;
                break;
            }
        }
        var subtitle = '';
        for (var l = amountBlockIdx + 1; l < block.length; l++) {
            var line = block[l].trim();
            if (!isAuxiliaryLine(line)) {
                // 防止把前一条交易的描述行误当成当前备注（跨交易污染）
                if (line === title) continue;
                subtitle = line;
                break;
            }
        }
        // 优先从金额行本身提取标题（大部分交易的描述和金额在同一行）
        if (!title) {
            var selfTitle = amountLine
                .replace(/[+-]\s*[¥￥]?\s*[\d,]+\.\d{2}/g, '')
                .replace(/[,，·]/g, '')
                .replace(/\s+/g, '')
                .trim();
            if (selfTitle && !/^[\d\s.,¥￥+-]+$/.test(selfTitle) && selfTitle.length >= 2) {
                title = selfTitle;
            }
        }
        // 如果仍为空，用后面的标题兜底
        if (!title && subtitle) {
            title = subtitle;
            subtitle = '';
        }

        // 如果标题还是空，从金额行本身提取（兜底）
        if (!title) {
            title = amountLine
                .replace(/[+-]\s*[¥￥]?\s*[\d,]+\.\d{2}/g, '')
                .replace(/[,，·]/g, '')
                .replace(/\s+/g, '')
                .trim();
            if (title && !/^[\d\s.,¥￥-]+$/.test(title)) {
                // 如果金额行本身没有中文，title 可能为空或只剩符号
            } else {
                title = '';
            }
        }

        var note = title;

        if (subtitle && subtitle !== title) {
            note = title + ' ' + subtitle;
        }
        note = note
            .replace(/[\d,]+\.\d{2}/g, '')
            .replace(/[¥￥]/g, '')
            .replace(/[,，·]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!note || note.length < 2) note = '账户明细';

        bills.push({
            date: date, type: type, amount: Math.abs(amt), note: note
        });
    }
    return bills;
}

// 兼容旧版银行流水解析器（作为无金额行时的兜底）
function parseBankStatementLegacy(lines, today, currentYear) {
    var bills = [];
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line || line.length < 3) continue;
        if (/日期|摘要|借方|贷方|余额|账号|卡号|交易明细|流水/.test(line) && !/\d{4}/.test(line)) continue;

        var date = today;
        var dateMatch = line.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
        if (dateMatch) {
            date = dateMatch[1] + '-' + dateMatch[2].padStart(2, '0') + '-' + dateMatch[3].padStart(2, '0');
        } else {
            dateMatch = line.match(/(\d{1,2})[月\-/](\d{1,2})/);
            if (dateMatch) {
                date = currentYear + '-' + dateMatch[1].padStart(2, '0') + '-' + dateMatch[2].padStart(2, '0');
            }
        }

        var allAmounts = line.match(/[\d,]+\.\d{2}/g);
        if (!allAmounts || allAmounts.length === 0) continue;

        var amountStrs = allAmounts.map(function(a) { return parseFloat(a.replace(/,/g, '')); });
        var amt = null;
        var type = '支出';
        if (amountStrs.length === 1) {
            amt = amountStrs[0];
            type = /贷方|收入|存入|转入/.test(line) ? '收入' : '支出';
        } else if (amountStrs.length >= 2) {
            amt = amountStrs[0];
            if (Math.abs(amt) < 0.01 && amountStrs.length > 1) amt = amountStrs[1];
            type = /贷方|收入|存入|转入/.test(line) ? '收入' : '支出';
        }
        if (!amt || isNaN(amt) || Math.abs(amt) < 0.01) continue;

        var note = line
            .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, '')
            .replace(/\d{1,2}[月\-/]\d{1,2}/g, '')
            .replace(/[\d,]+\.\d{2}/g, '')
            .replace(/借方|贷方|余额|支出|收入|存入|转入|转出/g, '')
            .replace(/[,，·]/g, '')
            .trim();
        if (!note || note.length < 2) note = '银行交易';

        bills.push({ date: date, type: type, amount: Math.abs(amt), note: note });
    }
    return bills;
}

// 解析器4：单笔支付/收款详情（微信/支付宝单笔交易截图）
function parseSinglePayment(lines, text, today, currentYear) {
    var bills = [];
    var amt = null;
    var type = '支出'; // 默认
    var date = today;
    var note = '';

    // 方式1：查找 "金额 ¥XXX" 或 "付款金额 ¥XXX" 等模式
    var amountPatterns = [
        /(?:付款|支付|交易|转账|收款|到账)\s*金额[：:\s]*[¥￥]?\s*([\d,]+\.\d{2})/,
        /金额[：:\s]*[¥￥]?\s*([\d,]+\.\d{2})/,
        /[¥￥]\s*([\d,]+\.\d{2})/,
        /([\d,]+\.\d{2})\s*元/,
    ];
    for (var p = 0; p < amountPatterns.length; p++) {
        var m = text.match(amountPatterns[p]);
        if (m) {
            amt = parseFloat(m[1].replace(/,/g, ''));
            break;
        }
    }

    if (!amt || isNaN(amt) || Math.abs(amt) < 0.01) {
        // 降级：查找最大的金额
        var allAmts = text.match(/[\d,]+\.\d{2}/g);
        if (allAmts) {
            var maxAmt = 0;
            for (var a = 0; a < allAmts.length; a++) {
                var val = parseFloat(allAmts[a].replace(/,/g, ''));
                if (val > maxAmt) maxAmt = val;
            }
            amt = maxAmt;
        }
    }

    if (!amt || isNaN(amt) || Math.abs(amt) < 0.01) return bills;

    // 判断类型：收款/到账/入账 → 收入；付款/支付/转账给他人 → 支出
    if (/收款成功|到账|入账|二维码收款|向你转账|转账给你|转入|存入/.test(text)) {
        type = '收入';
    } else if (/付款成功|支付成功|向.*转账|转出|消费/.test(text)) {
        type = '支出';
    } else if (/收款|到账/.test(text)) {
        type = '收入';
    } else {
        type = '支出';
    }

    // 提取日期
    var dateMatch = text.match(/(\d{4})[年\-/.](\d{1,2})[月\-/.](\d{1,2})/);
    if (dateMatch) {
        date = dateMatch[1] + '-' + dateMatch[2].padStart(2, '0') + '-' + dateMatch[3].padStart(2, '0');
    } else {
        dateMatch = text.match(/(\d{1,2})[月\-/](\d{1,2})/);
        if (dateMatch) {
            date = currentYear + '-' + dateMatch[1].padStart(2, '0') + '-' + dateMatch[2].padStart(2, '0');
        }
    }

    // 提取备注（对方名称/用途）
    var notePatterns = [
        /付款方[：:\s]*([^\n]{2,20})/,
        /收款方[：:\s]*([^\n]{2,20})/,
        /对方[：:\s]*([^\n]{2,20})/,
        /商户[：:\s]*([^\n]{2,20})/,
        /商品[：:\s]*([^\n]{2,20})/,
        /备注[：:\s]*([^\n]{2,30})/,
        /用途[：:\s]*([^\n]{2,30})/,
    ];
    for (var n = 0; n < notePatterns.length; n++) {
        var nm = text.match(notePatterns[n]);
        if (nm && nm[1] && nm[1].trim()) {
            note = nm[1].trim().replace(/[\s,，]+/g, '');
            break;
        }
    }
    if (!note) {
        // 尝试提取第一行有意义的中文作为备注
        for (var ln = 0; ln < lines.length; ln++) {
            var l = lines[ln].trim();
            if (/[\u4e00-\u9fa5]{3,}/.test(l) && !/金额|日期|时间|交易|成功/.test(l)) {
                note = l.replace(/[,，·\s]/g, '').substring(0, 20);
                break;
            }
        }
    }
    if (!note) note = (type === '收入' ? '收款' : '付款');

    bills.push({
        date: date, type: type, amount: Math.abs(amt), note: note
    });
    return bills;
}

// 解析器4.5：微信单笔转账/收款详情（如"转账-来自湖南常德 聂新华 +3000.00"）
function parseWeChatTransfer(lines, text, today, currentYear) {
    var bills = [];
    // 关键：Tesseract 常在中文间加空格，用于关键词匹配的部分先归一化
    var tns = text.replace(/\s+/g, '');
    var amt = null;
    var date = today;
    var note = '';
    var type = '收入';

    // 1. 提取金额：微信转账金额行没有空格干扰，直接匹配 "+3000.00"
    // 先修复 OCR 常见错误：Unicode减号→半角减号、全角符号→半角
    var amountText = text.replace(/[−—‐]/g, '-').replace(/[＋]/g, '+');
    var amountMatch = amountText.match(/([+-])\s*([\d,]+(?:\.\d{1,2})?)/);
    if (amountMatch) {
        amt = parseFloat(amountMatch[2].replace(/,/g, ''));
        var sign = amountMatch[1];
        // 优先级判断：扫码付款明确是支出；转账-来自是收入；转账-转给是支出
        if (/扫码付款/.test(tns)) {
            type = '支出';
            sign = '-';
        } else if (/来自|已转入|已收款|已到账/.test(tns) && sign === '-') {
            sign = '+';
            type = '收入';
        } else if (sign === '-') {
            // 纯负号：可能是支出
            type = '支出';
        } else if (sign === '+') {
            type = '收入';
        }
    } else {
        var allAmts = text.match(/[\d,]+\.\d{2}/g);
        if (allAmts) {
            var maxAmt = 0;
            for (var a = 0; a < allAmts.length; a++) {
                var val = parseFloat(allAmts[a].replace(/,/g, ''));
                if (val > maxAmt) maxAmt = val;
            }
            amt = maxAmt;
        }
    }

    // 三级回退：从文本中找所有看起来像金额的数字（排除11位手机号和10位以上交易单号）
    if (!amt || isNaN(amt)) {
        var allNums = text.match(/\d+(?:\.\d{1,2})?/g);
        if (allNums) {
            var candidates = [];
            for (var n2 = 0; n2 < allNums.length; n2++) {
                var num = parseFloat(allNums[n2]);
                // 排除11位手机号、10位以上交易单号、金额过小、金额过大
                if (num >= 0.01 && num <= 99999999 && allNums[n2].replace(/[.\-]/g,'').length < 10) {
                    candidates.push(num);
                }
            }
            if (candidates.length > 0) {
                // 取金额合理的数字（排除非常离谱的值）
                candidates.sort(function(a,b){return b-a;});
                // 优先取2~8位数以内的金额（最常见）
                for (var c = 0; c < candidates.length; c++) {
                    if (candidates[c] >= 1 && candidates[c] <= 9999999) {
                        amt = candidates[c];
                        break;
                    }
                }
                if (!amt || isNaN(amt)) amt = candidates[0];
                console.log('[parseWeChatTransfer] 三级回退找到金额:', amt);
            }
        }
    }

    // 2. 提取日期：从"转账时间"或"收款时间"后提取（去空格后匹配标签）（提前到金额判断前，确保无金额时也能有日期）
    var dateMatch = tns.match(/(?:转账时间|收款时间).*?(\d{4})年(\d{1,2})月(\d{1,2})日/);
    if (dateMatch) {
        date = dateMatch[1] + '-' + dateMatch[2].padStart(2, '0') + '-' + dateMatch[3].padStart(2, '0');
    } else {
        dateMatch = text.match(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/);
        if (dateMatch) {
            date = dateMatch[1] + '-' + dateMatch[2].padStart(2, '0') + '-' + dateMatch[3].padStart(2, '0');
        }
    }

    // 3. 提取备注：多种微信转账/支付格式
    // 优先级：扫码付款 > 转账-来自 > 转账-转给 > 二维码收款-来自
    // 注意：OCR可能输出"扫二维码付款"（带"二""维"中间字），用.*?容忍
    var senderMatch = tns.match(/扫.*?付款[-—]?给([^\d]{2,30})/);
    if (senderMatch) {
        note = '扫码付款给' + senderMatch[1].replace(/[,，]+/g, '').trim();
        type = '支出';  // 扫码付款 = 你付钱给别人
    }
    if (!note) {
        senderMatch = tns.match(/二.*?码收款[-—]?来自([^\d]{2,30})/);
        if (senderMatch) {
            note = '收款来自' + senderMatch[1].replace(/[,，]+/g, '').trim();
            type = '收入';  // 二维码收款 = 别人付钱给你
        }
    }
    if (!note) {
        senderMatch = tns.match(/转账[-—]?来自([^\d]{2,30})/);
        if (senderMatch) {
            note = senderMatch[1].replace(/[,，]+/g, '').trim();
            type = '收入';
        }
    }
    if (!note) {
        // 支持两种格式："转账-转给xxx" 和 "转账给xxx"
        // 用[^\d-]排除数字和横杠，正确停止在汉字（不会匹配到"-2000"）
        senderMatch = tns.match(/转账[-—]?转?给([^\d-]{2,30})/);
        if (senderMatch) {
            note = '转给' + senderMatch[1].replace(/[,，]+/g, '').trim();
            type = '支出';
        }
    }
    // 兜底：提取电话号码前面的中文名字
    if (!note) {
        for (var ln = 0; ln < lines.length; ln++) {
            var l = lines[ln].trim();
            var nameMatch = l.match(/([\u4e00-\u9fa5]{2,10})\s*(?:1\d{10}|\d{3,})/);
            if (nameMatch) {
                note = nameMatch[1].trim();
                break;
            }
        }
    }
    if (!note) {
        for (var ln2 = 0; ln2 < lines.length; ln2++) {
            var l2 = lines[ln2].trim();
            if (/[\u4e00-\u9fa5]{3,}/.test(l2) && !/当前状态|转账说明|转账时间|收款时间|转账单号|账单服务/.test(l2)) {
                note = l2.replace(/[,，·\s]/g, '').substring(0, 20);
                break;
            }
        }
    }
    if (!note) note = '微信转账';

    bills.push({
        date: date, type: type, amount: Math.abs(amt), note: note
    });
    return bills;
}

// 解析器5：客户付款截图
function parseCustomerPayment(lines, text, today, currentYear) {
    // 客户付款截图通常包含：付款方、收款方、金额、时间
    // 和单笔支付类似，但识别侧重点不同（更关注收付款双方信息）
    return parseSinglePayment(lines, text, today, currentYear);
}

// 解析器6：通用格式（兜底）
function parseGeneric(lines, text, today, currentYear) {
    var bills = [];
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;
        // 排除余额/尾号/收付方行
        if (/余额/.test(line) || /尾号/.test(line)) continue;
        if (/^(收|付)\s*方/.test(line)) continue;
        if (/^[收付]\s*方\s*\d+/.test(line)) continue;
        if (/^[¥￥]\s*[\d,]+\.\d{2}$/.test(line)) continue;

        var amt = extractAmount(line);
        if (!amt) continue;

        // 查找日期
        var date = today;
        var dateMatch = line.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2})/);
        if (dateMatch) {
            date = parseDateStr(dateMatch[1]) || today;
        } else {
            dateMatch = line.match(/(\d{1,2})[月\-](\d{1,2})/);
            if (dateMatch) {
                date = currentYear + '-' + dateMatch[1].padStart(2, '0') + '-' + dateMatch[2].padStart(2, '0');
            } else if (i + 1 < lines.length) {
                var nextDate = parseDateStr(lines[i + 1]);
                if (nextDate) date = nextDate;
            }
        }

        // 判断类型
        var type = '支出';
        if (line.indexOf('收入') !== -1 || line.indexOf('入账') !== -1 || amt > 0) {
            type = '收入';
        }

        // 提取备注
        var note = line.replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}/g, '')
            .replace(/\d{1,2}[月\-]\d{1,2}/g, '')
            .replace(/[¥￥]\s*[\d\s,.]+/g, '')
            .replace(/[+\-]\s*[\d\s,.]+/g, '')
            .replace(/\d[\d,]*\.\d{2}/g, '')
            .replace(/收入|支出|入账/g, '')
            .replace(/[,，·]/g, '')
            .trim();
        if (!note) note = 'OCR识别';

        bills.push({
            date: date, type: type, amount: Math.abs(amt), note: note
        });
    }
    return bills;
}

// ==================== OCR 调试支持 ====================
var _lastOcrText = '';
var _lastOcrUserId = null;
var _manualOcrType = '';
var _boxOcrText = '';  // v3.2: 框选识别文本（[type] text格式），仅参考

// 外部调用：手动指定OCR类型
function setManualOCRType(type) {
    _manualOcrType = type;
}

// 外部调用：切换调试面板
function toggleOcrDebug() {
    var body = document.getElementById('ocrDebugBody');
    var toggle = document.getElementById('ocrDebugToggle');
    if (body.style.display === 'none') {
        body.style.display = 'block';
        toggle.textContent = '收起 ▲';
        // 展开后图片才真正可见，需要重新初始化画布尺寸
        if (typeof initBoxCanvas === 'function') {
            setTimeout(function() { initBoxCanvas(); }, 60);
        }
    } else {
        body.style.display = 'none';
        toggle.textContent = '展开 ▼';
    }
}

// 展开/收起学习规则管理面板
function toggleLearnPanel() {
    var body = document.getElementById('learnPanelBody');
    var toggle = document.getElementById('learnPanelToggle');
    if (!body || !toggle) return;
    if (body.style.display === 'none') {
        body.style.display = 'block';
        toggle.textContent = '收起 ▲';
        initLearningPanel();
    } else {
        body.style.display = 'none';
        toggle.textContent = '展开 ▼';
    }
}

// 外部调用：用手动指定的类型重新解析上一张图
function reparseWithManualType() {
    // v3.2: 优先使用完整图片文本重解析（学习引擎需要完整文本做指纹匹配）
    // 框选文本 ([type] text 格式) 不兼容解析器，仅做参考
    var reparseText = _lastOcrText || window._boxOcrText;
    if (!reparseText) {
        showToast('没有可重新解析的OCR数据，请先上传图片', 'error');
        return;
    }
    _manualOcrType = document.getElementById('debugManualType').value;
    // 注意：不覆盖 _ocrLastText，保留完整图片文本用于学习指纹匹配
    parseOCRText(reparseText, _lastOcrUserId || window._previewUserId);
}

// 外部调用：复制 OCR 原始文本
function copyOcrRawText() {
    var textarea = document.getElementById('debugRawText');
    if (!textarea) return;
    var text = textarea.value;
    if (!text) {
        showToast('没有可复制的内容', 'warning');
        return;
    }
    function fallbackCopy() {
        textarea.select();
        textarea.setSelectionRange(0, 99999);
        try {
            var ok = document.execCommand('copy');
            showToast(ok ? 'OCR原始文本已复制' : '复制失败，请手动复制', ok ? 'success' : 'error');
        } catch (e) {
            showToast('复制失败，请手动复制', 'error');
        }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function() {
            showToast('OCR原始文本已复制', 'success');
        }).catch(function() {
            fallbackCopy();
        });
    } else {
        fallbackCopy();
    }
}

// ==================== 主解析入口 ====================
function parseOCRText(text, userId, preDetectedType) {
    if (!text || !text.trim()) {
        showToast('OCR未能识别到文字，请尝试更清晰的截图', 'error');
        return;
    }

    // 保存原始文本和userId，供手动重新解析使用
    _lastOcrText = text;
    _lastOcrUserId = userId;

    var lines = text.split(/\n/).filter(function(l) { return l.trim(); });
    var today = new Date().toISOString().split('T')[0];
    var yearMatch = text.match(/20\d{2}/);
    var currentYear = yearMatch ? yearMatch[0] : String(new Date().getFullYear());

    // 第0步（v3.1新增）：学习引擎预检 —— 如果匹配到学习规则且有截图类型记录，直接使用
    var manualOverride = _manualOcrType;
    _manualOcrType = '';

    return _OCR_LEARN.match(text).then(function(learnMatch) {
        var learnedType = null;
        if (learnMatch && learnMatch.rule && learnMatch.rule.screenshotType) {
            learnedType = learnMatch.rule.screenshotType;
            console.log('[OCR学习] ✓匹配到学习规则！类型=' + learnedType + '，相似度=' + learnMatch.similarity.toFixed(2) + '，规则ID=' + learnMatch.rule.id);
        } else if (learnMatch && learnMatch.rule) {
            // v3.2: 旧规则可能没有 screenshotType，尝试自动检测
            var autoDetected = detectScreenshotType(text, lines);
            console.log('[OCR学习] 匹配到旧规则（无解析器类型记录），自动检测为=' + autoDetected + '，相似度=' + learnMatch.similarity.toFixed(2) + '，建议删除旧规则重新学习');
            // 不自动应用自动检测的类型（可能不准确），但仍记录日志
        } else {
            console.log('[OCR学习] 未匹配到学习规则（可能是首次使用此截图格式）');
        }

        // 第1步：检测截图类型
        // 优先级：手动覆盖 > 第一关预判 > 学习规则 > 特征检测
        // 说明：第一关预判(preDetectedType)是基于精调特征判断的可靠模式，
        //       优先于学习规则，防止旧的错误学习规则破坏锁定的识别模式。
        //       学习规则仅在无预判时才使用。
        var screenshotType = manualOverride || preDetectedType || learnedType || detectScreenshotType(text, lines);

        if (learnedType && !manualOverride) {
            console.log('[OCR学习] 使用学习规则指定的解析器：' + learnedType);
        }

        // 第2步：根据类型调用对应的独立解析器
        var parserUsed = '';
        var bills = [];
        switch (screenshotType) {
            case 'wechatBill':
                bills = parseWeChatBill(lines, today, currentYear);
                parserUsed = '微信账单列表';
                break;
            case 'alipayBill':
                bills = parseAlipayBill(lines, today, currentYear);
                parserUsed = '支付宝账单列表';
                break;
            case 'bankStatement':
                bills = parseBankStatement(lines, today, currentYear);
                parserUsed = '银行流水';
                break;
            case 'wechatTransfer':
                bills = parseWeChatTransfer(lines, text, today, currentYear);
                parserUsed = '微信转账';
                break;
            case 'singlePayment':
                bills = parseSinglePayment(lines, text, today, currentYear);
                parserUsed = '单笔支付/收款';
                break;
            case 'customerPayment':
                bills = parseCustomerPayment(lines, text, today, currentYear);
                parserUsed = '客户付款截图';
                break;
            default:
                bills = parseGeneric(lines, text, today, currentYear);
                parserUsed = '通用格式';
                break;
        }

        // 第3步：如果主解析器无结果且非手动模式且非学习规则指定，尝试用通用解析器兜底
        var fallbackUsed = false;
        if (bills.length === 0 && screenshotType !== 'generic' && !manualOverride && !learnedType) {
            bills = parseGeneric(lines, text, today, currentYear);
            fallbackUsed = true;
        }

        // --- 填充调试面板 ---
        var panel = document.getElementById('ocrDebugPanel');
        if (panel) {
            if (!window._ocrBatchMode) panel.style.display = 'block';

            var typeLabel = learnedType || detectScreenshotType(text, lines);
            var typeMap = {
                'wechatBill': '微信账单列表', 'alipayBill': '支付宝账单列表',
                'bankStatement': '银行流水', 'wechatTransfer': '微信转账',
                'singlePayment': '单笔支付/收款', 'customerPayment': '客户付款截图', 'generic': '通用格式'
            };
            document.getElementById('debugDetectedType').textContent = typeMap[typeLabel] || typeLabel;
            document.getElementById('debugParser').textContent = parserUsed +
                (manualOverride ? ' (手动指定)' : '') +
                (learnedType ? ' (学习引擎)' : '');
            document.getElementById('debugResultCount').textContent = bills.length === 0
                ? '⚠ 0条（' + (fallbackUsed ? '降级到通用解析器仍无结果' : '请尝试手动指定类型或检查截图质量') + '）'
                : '✓ ' + bills.length + '条' + (fallbackUsed ? '（已降级到通用解析器）' : '');
            document.getElementById('debugRawText').value = text;
            // 调试信息默认折叠（很少用到），需要时手动展开
            document.getElementById('ocrDebugBody').style.display = 'none';
            document.getElementById('ocrDebugToggle').textContent = '展开 ▼';
        }

        // --- 控制台日志 ---
        console.log('[OCR] 自动检测类型:', typeMap[detectScreenshotType(text, lines)] || detectScreenshotType(text, lines));
        console.log('[OCR] 实际使用解析器:', parserUsed,
            manualOverride ? '(手动)' : '',
            learnedType ? '(学习引擎)' : '');
        console.log('[OCR] 识别结果:', bills.length, '条');
        console.log('[OCR] 原始文本:\n' + text);

        // 第4步：全局余额过滤
        var balanceAmounts = new Set();
        var rawLines = text.split(/\n/);
        for (var bf = 0; bf < rawLines.length; bf++) {
            var bl = rawLines[bf].trim();
            if (!bl) continue;
            if (/余额/.test(bl) || /尾号/.test(bl) || /^(收|付)\s*方/.test(bl) || /^[收付]\s*方\s*\d+/.test(bl) || /^[¥￥]\s*[\d,]+\.\d{2}$/.test(bl) || /年\s*\d{1,2}\s*月.*[支出收入]/.test(bl) || /支出.*收入|收入.*支出/.test(bl)) {
                var bm = bl.match(/[\d,]+\.\d{2}/g);
                if (bm) bm.forEach(function(v) { balanceAmounts.add(parseFloat(v.replace(/,/g, ''))); });
            }
        }
        var filteredBills = [];
        for (var fi = 0; fi < bills.length; fi++) {
            if (balanceAmounts.has(bills[fi].amount)) {
                console.log('[OCR] 过滤疑似余额: ¥' + bills[fi].amount.toFixed(2) + ' | ' + bills[fi].note);
                continue;
            }
            filteredBills.push(bills[fi]);
        }
        bills = filteredBills;
        console.log('[OCR v2.5] 全局过滤后剩余:', bills.length, '条');

        // 第5步：屏蔽无效信息（占位备注 = 该行没识别到真实交易内容）
        var noiseRemoved = 0;
        var cleanBills = [];
        for (var nbi = 0; nbi < bills.length; nbi++) {
            if (isNoiseBill(bills[nbi])) {
                console.log('[OCR] 屏蔽无效行: ' + bills[nbi].date + ' | ' + bills[nbi].type + ' | ' + bills[nbi].amount + ' | ' + bills[nbi].note);
                noiseRemoved++;
                continue;
            }
            cleanBills.push(bills[nbi]);
        }
        if (cleanBills.length > 0) {
            bills = cleanBills;
        }
        if (noiseRemoved > 0 && cleanBills.length > 0) {
            setTimeout(function() { showToast('已自动屏蔽 ' + noiseRemoved + ' 条无效信息', 'info'); }, 400);
        }
        console.log('[OCR] 无效信息过滤后剩余:', bills.length, '条');

        // ---- 学习引擎自动修正（锁定模式跳过，保护精调结果） ----
        if (bills.length > 0) {
            return _OCR_LEARN.autoCorrect(bills, text, screenshotType).then(function(result) {
                bills = result.bills;
                // 合并预检的解析器类型信息
                if (learnedType && !result.screenshotType) {
                    result.screenshotType = learnedType;
                }
                window._ocrCorrectionInfo = result;
                // 保存当前使用的截图类型，供 saveAsLearningRule 使用
                window._ocrCurrentScreenshotType = screenshotType;
                if (result.applied) {
                    console.log('[OCR学习] 自动修正了 ' + result.correctionCount + ' 个字段，相似度=' + (result.match ? result.match.similarity.toFixed(2) : 'N/A'));
                }
                if (bills.length === 0) {
                    window._ocrCurrentScreenshotType = screenshotType;
                    showToast('未能从截图中识别到账单数据，请检查截图质量', 'error');
                    return;
                }
                showPreview(bills, userId);
            }).catch(function() {
                window._ocrCurrentScreenshotType = screenshotType;
                if (bills.length === 0) {
                    showToast('未能从截图中识别到账单数据，请检查截图质量', 'error');
                    return;
                }
                showPreview(bills, userId);
            });
        } else {
            window._ocrCurrentScreenshotType = screenshotType;
            showToast('未能从截图中识别到账单数据，请检查截图质量', 'error');
        }
    });
}

// 本地模型返回结构化账单(records)时，直接映射进预览，跳过文本正则解析
//   每条记录: { date, type(收入/支出 或 in/out), amount(数字), note }
function applyLocalRecords(records, userId, mode) {
    var bills = [];
    (records || []).forEach(function(r) {
        if (!r) return;
        var amount = parseFloat(String(r.amount == null ? '' : r.amount).replace(/[^\d.\-]/g, ''));
        if (!isFinite(amount) || amount === 0) return;
        var type = '支出';
        var t = String(r.type == null ? '' : r.type).toLowerCase();
        if (t.indexOf('收') >= 0 || t === 'in' || t === 'income' || t === '+' || t.indexOf('支出') >= 0) {
            type = (t.indexOf('收') >= 0 || t === 'in' || t === 'income' || t === '+') ? '收入' : '支出';
        }
        var rawDate = String(r.date == null ? '' : r.date).trim();
        var date = (typeof parseDateStr === 'function' && parseDateStr(rawDate)) ? parseDateStr(rawDate) : rawDate;
        bills.push({
            date: date,
            type: type,
            amount: Math.abs(amount),
            note: String(r.note == null ? '' : r.note).trim()
        });
    });
    if (bills.length === 0) {
        showToast('本地模型未返回有效账单，已退回文本解析', 'info');
        return;
    }
    console.log('[OCR本地模型] 结构化账单直接进预览:', bills.length, '条');
    showPreview(bills, userId);
}
function init() {
    // 初始化云同步，再迁移旧数据，再加载
    initCloudSync().then(function() {
        return loadOCRConfig(); // 加载OCR引擎配置（异步，不阻塞）
    }).then(function() {
        return _migrateFromLocalStorage();
    }).then(function() {
        return Promise.all([
            loadData(),
            _IDB.getItem('billApp_lastAccount').then(function(v) { _CACHE.lastAcct = v; }),
            _IDB.getItem('billApp_savedCred').then(function(v) { _CACHE.cred = v; }),
            _IDB.getItem('billApp_deletedBills').then(function(v) {
                if (v) {
                    try { _deletedBills = typeof v === 'string' ? JSON.parse(v) : v; } catch(e) {}
                    _cleanDeletedBills();
                }
            }).catch(function() {}),
        ]);
    }).then(function() {
        // 预加载列宽缓存
        return _IDB.getItem(getColWidthsKey()).then(function(raw) {
            if (raw) _COL_WIDTH_CACHE[getColWidthsKey()] = typeof raw === 'string' ? JSON.parse(raw) : raw;
        }).catch(function() {});
    }).then(function() {
        initLogin();

        // 加载学习规则计数（异步，不阻塞）
        initLearningPanel();

        // 检查是否已登录
        var lastId = _CACHE.lastAcct;
        if (lastId && APP_DATA.accounts.find(function(a) { return a.id === lastId; })) {
            // 用户之前登录过，显示登录界面
        }
    }).catch(function(e) {
        console.error('[初始化] 初始化流程失败:', e);
        // 任何初始化错误都不应阻塞登录，强制创建默认账号
        if (APP_DATA.accounts.length === 0) {
            APP_DATA.accounts.push({
                id: 'admin_default',
                name: '管理员',
                password: '123456',
                role: 'admin',
                createdAt: new Date().toISOString()
            });
            saveData();
        }
        initLogin();
    });
}

// 页面加载完成后初始化
document.addEventListener('DOMContentLoaded', function() {
    // 输出版本号，方便确认是否加载到最新代码
    console.log('[记账App] 版本 v50 | ' + new Date().toISOString());
    // 先把表头按当前列的真相纠正（旧缓存的 index.html 表头会缺列/顺序错）
    ensureHomeTableHeader();
    // 拼接固定显示的 GitHub Token
    (function(){
        var p1 = document.getElementById('tkPt1');
        var p2 = document.getElementById('tkPt2');
        var inp = document.getElementById('fixedTokenDisplay');
        if (p1 && p2 && inp) {
            inp.value = p1.textContent + p2.textContent;
        }
    })();
    init();
    // 还原「多图识别」开关上次的状态
    restoreBatchSwitch();
    // 右下角「+」按钮可拖动
    initFabDrag();
});

// 右下角浮动按钮拖拽
function initFabDrag() {
    var fab = document.getElementById('fabAddBill');
    if (!fab) return;
    var startX, startY, startLeft, startTop;
    var moved = false;
    var DRAG_THRESHOLD = 6; // 移动超过6px才算拖拽

    // 接管点击事件：拖拽时不触发
    fab.onclick = function(e) {
        if (!moved) openManualEntryFromHome();
    };

    function onStart(e) {
        moved = false;
        var touch = e.touches ? e.touches[0] : e;
        startX = touch.clientX;
        startY = touch.clientY;
        var rect = fab.getBoundingClientRect();
        startLeft = rect.left;
        startTop = rect.top;
        // 不在这里 preventDefault，否则会导致 click 事件无法触发
    }

    function onMove(e) {
        if (startX === undefined) return;
        var touch = e.touches ? e.touches[0] : e;
        var dx = touch.clientX - startX;
        var dy = touch.clientY - startY;
        if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
        // 确认拖拽后才阻止默认行为（防止页面滚动），此时 click 不会触发
        e.preventDefault();
        moved = true;
        fab.classList.add('dragging');
        var newLeft = startLeft + dx;
        var newTop = startTop + dy;
        // 限制在视口内
        var maxLeft = window.innerWidth - fab.offsetWidth - 8;
        var maxTop = window.innerHeight - fab.offsetHeight - 8;
        newLeft = Math.max(8, Math.min(newLeft, maxLeft));
        newTop = Math.max(8, Math.min(newTop, maxTop));
        fab.style.left = newLeft + 'px';
        fab.style.top = newTop + 'px';
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
    }

    function onEnd(e) {
        fab.classList.remove('dragging');
        startX = startY = undefined;
    }

    fab.addEventListener('touchstart', onStart, { passive: true });
    fab.addEventListener('touchmove', onMove, { passive: false });
    fab.addEventListener('touchend', onEnd);
}

// 点击弹窗遮罩关闭
document.addEventListener('click', function(e) {
    if (e.target.classList.contains('modal-overlay')) {
        // 不自动关闭，需要显式调用closeModal
    }
});

// 确保忘记密码弹窗的关闭按钮有效
document.querySelector('#forgotPasswordModal .btn-close') && document.querySelector('#forgotPasswordModal .btn-close').addEventListener('click', function() {
    closeModal('forgotPasswordModal');
});

// ==================== OCR 框选识别模式 ====================
var _ocrMode = 'auto';
var _boxColor = 'amount';
var _boxes = [];
var _isDrawingBox = false;
var _currentBoxStart = null;
var _lastTouchPos = null;
var _boxCtx = null;
var _imageZoom = 1.0;

function setOCRMode(mode) {
    _ocrMode = mode;
    document.querySelectorAll('.btn-ocr-mode').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    });
    var boxToolbar = document.getElementById('boxOcrToolbar');
    var boxHint = document.getElementById('boxOcrHint');
    var boxTemplateBar = document.getElementById('boxTemplateBar');
    if (mode === 'box') {
        boxToolbar.style.display = 'flex';
        boxHint.style.display = 'block';
        if (boxTemplateBar) boxTemplateBar.style.display = 'flex';
        initBoxCanvas();
        refreshBoxTemplateSelect();
    } else {
        boxToolbar.style.display = 'none';
        boxHint.style.display = 'none';
        if (boxTemplateBar) boxTemplateBar.style.display = 'none';
    }
}

function setBoxColor(color) {
    _boxColor = color;
    document.querySelectorAll('.box-color-btn').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.color === color);
    });
}

function zoomIn() {
    _imageZoom = Math.min(_imageZoom + 0.25, 3.0);
    applyImageZoom();
}

function zoomOut() {
    _imageZoom = Math.max(_imageZoom - 0.25, 0.5);
    applyImageZoom();
}

function resetZoom() {
    _imageZoom = 1.0;
    applyImageZoom();
}

function applyImageZoom() {
    var wrapper = document.getElementById('imagePreviewWrapper');
    var zoomText = document.getElementById('zoomLevel');
    if (wrapper) {
        wrapper.style.transform = 'scale(' + _imageZoom + ')';
    }
    if (zoomText) {
        zoomText.textContent = Math.round(_imageZoom * 100) + '%';
    }
}

function initBoxCanvas() {
    var wrapper = document.getElementById('imagePreviewWrapper');
    var img = document.getElementById('previewImage');
    var canvas = document.getElementById('boxCanvas');
    if (!wrapper || !img || !canvas) return;
    if (!img.clientWidth || !img.clientHeight) return;

    canvas.width = img.clientWidth;
    canvas.height = img.clientHeight;
    canvas.style.width = img.clientWidth + 'px';
    canvas.style.height = img.clientHeight + 'px';

    _boxCtx = canvas.getContext('2d');
    drawBoxes();
    applyImageZoom();
}

function clearAllBoxes() {
    _boxes = [];
    initBoxCanvas();
    drawBoxes();
}

function drawBoxes() {
    if (!_boxCtx) return;
    var canvas = document.getElementById('boxCanvas');
    _boxCtx.clearRect(0, 0, canvas.width, canvas.height);

    var colors = {
        amount: 'rgba(232, 93, 117, 0.85)',
        note: 'rgba(74, 144, 217, 0.85)',
        date: 'rgba(0, 184, 148, 0.85)'
    };

    _boxes.forEach(function(box) {
        var color = colors[box.type] || colors.amount;
        _boxCtx.strokeStyle = color;
        _boxCtx.lineWidth = 2;
        _boxCtx.strokeRect(box.x, box.y, box.w, box.h);

        _boxCtx.fillStyle = color.replace('0.85', '0.12');
        _boxCtx.fillRect(box.x, box.y, box.w, box.h);

        _boxCtx.fillStyle = color;
        _boxCtx.font = 'bold 12px sans-serif';
        var label = box.type === 'amount' ? '金额' : box.type === 'note' ? '备注' : '日期';
        _boxCtx.fillText(label, box.x + 4, box.y + 14);
    });
}

function recognizeBoxes() {
    if (!_boxes || _boxes.length === 0) {
        showToast('请先绘制识别框', 'error');
        return;
    }
    var userId = document.getElementById('importUser').value;
    if (!userId) { _blinkImportUser(); }

    var file = window._currentOCRFile;
    if (!file) {
        showToast('没有可识别的图片', 'error');
        return;
    }

    var progressDiv = document.getElementById('ocrProgress');
    var progressText = document.getElementById('ocrProgressText');
    progressDiv.style.display = 'flex';
    var engineLabels = { tesseract: 'Tesseract', baidu: '百度AI', tencent: '腾讯云', local: '本地模型', browser: '本地强模型' };
    progressText.textContent = '正在用' + (engineLabels[_ocrEngine] || '') + '识别选中区域...';

    var img = new Image();
    img.onload = function() {
        var canvas = document.createElement('canvas');
        var ctx = canvas.getContext('2d');
        canvas.width = img.width;
        canvas.height = img.height;
        ctx.drawImage(img, 0, 0);

        var displayImg = document.getElementById('previewImage');
        var scaleX = img.width / displayImg.clientWidth;
        var scaleY = img.height / displayImg.clientHeight;

        var boxResults = [];
        _boxes.forEach(function(box) {
            var sx = Math.floor(box.x * scaleX);
            var sy = Math.floor(box.y * scaleY);
            var sw = Math.floor(box.w * scaleX);
            var sh = Math.floor(box.h * scaleY);

            sx = Math.max(0, sx);
            sy = Math.max(0, sy);
            sw = Math.min(sw, img.width - sx);
            sh = Math.min(sh, img.height - sy);

            var regionCanvas = document.createElement('canvas');
            regionCanvas.width = sw;
            regionCanvas.height = sh;
            var regionCtx = regionCanvas.getContext('2d');
            regionCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);

            boxResults.push({
                type: box.type,
                x: box.x,
                y: box.y,
                image: regionCanvas.toDataURL('image/png')
            });
        });

        var completed = 0;
        var recognized = [];
        boxResults.forEach(function(br) {
            ocrRecognize(br.image, {
                langMode: 'line',
                logger: function(info) {
                    if (info.status === 'recognizing text') {
                        var pct = Math.round((completed + info.progress) / boxResults.length * 100);
                        progressText.textContent = '正在识别... ' + pct + '%';
                    }
                }
            }).then(function(result) {
                completed++;
                recognized.push({
                    type: br.type,
                    x: br.x,
                    y: br.y,
                    text: (result.text || '').trim()
                });
                if (completed === boxResults.length) {
                    progressDiv.style.display = 'none';
                    var bills = groupBoxResultsIntoBills(recognized);
                    if (bills.length > 0) {
                        // v3.2: 框选识别集成学习引擎
                        // 注意：不覆盖 _ocrLastText/_lastOcrText（保留完整图片文本用作学习指纹）
                        // boxText 仅用于参考，不参与解析器/学习引擎
                        var boxText = recognized.map(function(r){return '['+r.type+'] '+r.text;}).join('\n');
                        window._boxOcrText = boxText;
                        // 仅在首次（无自动OCR结果时）设置基础文本
                        if (!_lastOcrText) _lastOcrText = boxText;
                        if (!_lastOcrUserId) _lastOcrUserId = userId;
                        // 尝试从框选文本推断截图类型（优先检测微信转账特征）
                        var boxTns = boxText.replace(/\s+/g,'');
                        if (/对方已收钱|转账说明|微信转账/.test(boxTns)) {
                            window._ocrCurrentScreenshotType = 'wechatTransfer';
                        } else if (/支付宝|交易记录/.test(boxTns)) {
                            window._ocrCurrentScreenshotType = 'alipayBill';
                        } else {
                            // 保持已有的类型（来自自动识别），不覆盖
                            if (!window._ocrCurrentScreenshotType) window._ocrCurrentScreenshotType = 'generic';
                        }
                        showPreview(bills, userId);
                    } else {
                        showToast('未能从框选区域中识别到有效账单', 'error');
                    }
                }
            }).catch(function() {
                completed++;
                if (completed === boxResults.length) {
                    progressDiv.style.display = 'none';
                    if (recognized.length > 0) {
                        var bills = groupBoxResultsIntoBills(recognized);
                        if (bills.length > 0) {
                            var bText = recognized.map(function(r){return '['+r.type+'] '+r.text;}).join('\n');
                            window._boxOcrText = bText;
                            if (!_lastOcrText) _lastOcrText = bText;
                            if (!_lastOcrUserId) _lastOcrUserId = userId;
                            var bTns = bText.replace(/\s+/g,'');
                            if (/对方已收钱|转账说明|微信转账/.test(bTns)) window._ocrCurrentScreenshotType = 'wechatTransfer';
                            else if (/支付宝|交易记录/.test(bTns)) window._ocrCurrentScreenshotType = 'alipayBill';
                            else if (!window._ocrCurrentScreenshotType) window._ocrCurrentScreenshotType = 'generic';
                            showPreview(bills, userId);
                        }
                        else showToast('识别完成，但未能组合成有效账单', 'error');
                    } else {
                        showToast('框选区域识别失败', 'error');
                    }
                }
            });
        });
    };
    img.src = URL.createObjectURL(file);
}

function groupBoxResultsIntoBills(results) {
    results.sort(function(a, b) { return a.y - b.y; });
    var groups = [];
    var threshold = 40;

    results.forEach(function(r) {
        var placed = false;
        for (var i = 0; i < groups.length; i++) {
            if (Math.abs(r.y - groups[i].y) < threshold) {
                groups[i].items.push(r);
                groups[i].y = (groups[i].y * (groups[i].items.length - 1) + r.y) / groups[i].items.length;
                placed = true;
                break;
            }
        }
        if (!placed) {
            groups.push({ y: r.y, items: [r] });
        }
    });

    var bills = [];
    groups.forEach(function(g) {
        var amount = null, note = null, date = null;
        g.items.forEach(function(item) {
            if (item.type === 'amount') {
                var amt = extractAmount(item.text);
                if (amt) amount = amt;
            } else if (item.type === 'note') {
                note = item.text.trim();
            } else if (item.type === 'date') {
                date = parseDateStr(item.text);
            }
        });

        if (amount) {
            bills.push({
                date: date || new Date().toISOString().split('T')[0],
                type: amount < 0 ? '支出' : '收入',
                amount: Math.abs(amount),
                note: note || '框选识别'
            });
        }
    });

    return bills;
}

// ============================================================
// ✨【新增】框选模板功能：把框选位置保存为模板，下次同类型图自动框选
//   模板存相对坐标(0-1)，适配不同尺寸图片
//   存储：IndexedDB (billApp_boxTemplates)
// ============================================================
var _boxTemplates = [];

// 加载框选模板列表
function loadBoxTemplates() {
    return _IDB.getItem('billApp_boxTemplates').then(function(saved) {
        try {
            _boxTemplates = saved ? JSON.parse(saved) : [];
        } catch(e) { _boxTemplates = []; }
        refreshBoxTemplateSelect();
        return _boxTemplates;
    });
}

// 刷新模板下拉框
function refreshBoxTemplateSelect() {
    var sel = document.getElementById('boxTemplateSelect');
    if (!sel) return;
    sel.innerHTML = '<option value="">-- 选择模板 --</option>';
    _boxTemplates.forEach(function(t, i) {
        var opt = document.createElement('option');
        opt.value = i;
        opt.textContent = t.name + (t.boxCount ? ' (' + t.boxCount + '框)' : '');
        sel.appendChild(opt);
    });
}

// 保存当前框选为模板
function saveBoxTemplate() {
    if (!_boxes || _boxes.length === 0) {
        showToast('请先框选区域（金额/备注/日期）再保存模板', 'error');
        return;
    }
    var displayImg = document.getElementById('previewImage');
    var displayW = displayImg.clientWidth || 1;
    var displayH = displayImg.clientHeight || 1;

    // 转为相对坐标(0-1)，适配不同尺寸图
    var templateBoxes = _boxes.map(function(b) {
        return {
            type: b.type,
            rx: b.x / displayW,
            ry: b.y / displayH,
            rw: b.w / displayW,
            rh: b.h / displayH
        };
    });

    var name = prompt('为这个框选模板起个名字（如：微信转账详情页）：', '框选模板' + (_boxTemplates.length + 1));
    if (!name) return;

    _boxTemplates.push({
        name: name,
        boxes: templateBoxes,
        boxCount: _boxes.length,
        createdAt: new Date().toISOString()
    });
    _IDB.setItem('billApp_boxTemplates', JSON.stringify(_boxTemplates));
    refreshBoxTemplateSelect();
    showToast('📘 框选模板已保存：' + name, 'success');
}

// 应用选中的模板（自动框选相同位置）
function applyBoxTemplate() {
    var sel = document.getElementById('boxTemplateSelect');
    if (!sel || sel.value === '') {
        showToast('请先选择一个模板', 'error');
        return;
    }
    var idx = parseInt(sel.value, 10);
    var tpl = _boxTemplates[idx];
    if (!tpl || !tpl.boxes) return;

    var displayImg = document.getElementById('previewImage');
    var displayW = displayImg.clientWidth || 1;
    var displayH = displayImg.clientHeight || 1;

    _boxes = tpl.boxes.map(function(b) {
        return {
            type: b.type,
            x: Math.round(b.rx * displayW),
            y: Math.round(b.ry * displayH),
            w: Math.round(b.rw * displayW),
            h: Math.round(b.rh * displayH)
        };
    });
    drawBoxes();
    showToast('已应用框选模板：' + tpl.name + '（' + tpl.boxCount + '个框）', 'success');
}

// 删除选中的模板
function deleteBoxTemplate() {
    var sel = document.getElementById('boxTemplateSelect');
    if (!sel || sel.value === '') {
        showToast('请先选择要删除的模板', 'error');
        return;
    }
    var idx = parseInt(sel.value, 10);
    if (!confirm('确定删除框选模板「' + _boxTemplates[idx].name + '」吗？')) return;
    _boxTemplates.splice(idx, 1);
    _IDB.setItem('billApp_boxTemplates', JSON.stringify(_boxTemplates));
    refreshBoxTemplateSelect();
    showToast('已删除框选模板', 'info');
}

// 框选画布交互
(function initBoxCanvasEvents() {
    var canvas = document.getElementById('boxCanvas');
    if (!canvas) return;

    function getPos(e) {
        var rect = canvas.getBoundingClientRect();
        var clientX = e.clientX;
        var clientY = e.clientY;
        if (e.touches && e.touches.length > 0) {
            clientX = e.touches[0].clientX;
            clientY = e.touches[0].clientY;
        } else if (e.changedTouches && e.changedTouches.length > 0) {
            clientX = e.changedTouches[0].clientX;
            clientY = e.changedTouches[0].clientY;
        }
        return {
            x: (clientX - rect.left) / _imageZoom,
            y: (clientY - rect.top) / _imageZoom
        };
    }

    canvas.addEventListener('mousedown', function(e) {
        if (_ocrMode !== 'box') return;
        e.preventDefault();
        _isDrawingBox = true;
        _currentBoxStart = getPos(e);
    });

    canvas.addEventListener('mousemove', function(e) {
        if (!_isDrawingBox || !_currentBoxStart) return;
        e.preventDefault();
        var pos = getPos(e);
        var x = Math.min(_currentBoxStart.x, pos.x);
        var y = Math.min(_currentBoxStart.y, pos.y);
        var w = Math.abs(pos.x - _currentBoxStart.x);
        var h = Math.abs(pos.y - _currentBoxStart.y);

        drawBoxes();
        var colors = {
            amount: 'rgba(232, 93, 117, 0.85)',
            note: 'rgba(74, 144, 217, 0.85)',
            date: 'rgba(0, 184, 148, 0.85)'
        };
        var color = colors[_boxColor] || colors.amount;
        _boxCtx.strokeStyle = color;
        _boxCtx.lineWidth = 2;
        _boxCtx.strokeRect(x, y, w, h);
    });

    canvas.addEventListener('mouseup', function(e) {
        if (!_isDrawingBox) return;
        _isDrawingBox = false;
        var pos = getPos(e);
        var x = Math.min(_currentBoxStart.x, pos.x);
        var y = Math.min(_currentBoxStart.y, pos.y);
        var w = Math.abs(pos.x - _currentBoxStart.x);
        var h = Math.abs(pos.y - _currentBoxStart.y);
        if (w > 10 && h > 10) {
            _boxes.push({ type: _boxColor, x: x, y: y, w: w, h: h });
        }
        drawBoxes();
    });

    canvas.addEventListener('touchstart', function(e) {
        if (_ocrMode !== 'box') return;
        e.preventDefault();
        _isDrawingBox = true;
        _currentBoxStart = getPos(e);
        _lastTouchPos = _currentBoxStart;
    }, { passive: false });

    canvas.addEventListener('touchmove', function(e) {
        if (!_isDrawingBox || !_currentBoxStart) return;
        e.preventDefault();
        var pos = getPos(e);
        _lastTouchPos = pos;
        var x = Math.min(_currentBoxStart.x, pos.x);
        var y = Math.min(_currentBoxStart.y, pos.y);
        var w = Math.abs(pos.x - _currentBoxStart.x);
        var h = Math.abs(pos.y - _currentBoxStart.y);

        drawBoxes();
        var colors = {
            amount: 'rgba(232, 93, 117, 0.85)',
            note: 'rgba(74, 144, 217, 0.85)',
            date: 'rgba(0, 184, 148, 0.85)'
        };
        var color = colors[_boxColor] || colors.amount;
        _boxCtx.strokeStyle = color;
        _boxCtx.lineWidth = 2;
        _boxCtx.strokeRect(x, y, w, h);
    }, { passive: false });

    canvas.addEventListener('touchend', function(e) {
        if (!_isDrawingBox) return;
        _isDrawingBox = false;
        var pos = _lastTouchPos || getPos(e);
        var x = Math.min(_currentBoxStart.x, pos.x);
        var y = Math.min(_currentBoxStart.y, pos.y);
        var w = Math.abs(pos.x - _currentBoxStart.x);
        var h = Math.abs(pos.y - _currentBoxStart.y);
        if (w > 10 && h > 10) {
            _boxes.push({ type: _boxColor, x: x, y: y, w: w, h: h });
        }
        drawBoxes();
        _lastTouchPos = null;
    });
})();
