import {CATEGORIES} from "../constants/LoggerConstants.js";
import zonesDatabase from "../data/ZonesDatabase.js";
import settingsSync from "../utils/SettingsSync.js";

// Memory guard only. The "max players" setting limits what is listed, never what is
// tracked: a PK arriving after the list filled up used to be dropped without an alert.
const TRACKING_CAP = 1000;

class Player {
    constructor(posX, posY, id, nickname, guildName1, faction, allianceName, equipments, spells) {
        this.posX = posX;
        this.posY = posY;
        this.oldPosX = posX;
        this.oldPosY = posY;
        this.id = id;
        this.nickname = nickname;
        this.guildName = guildName1;
        this.allianceName = allianceName || null;
        this.faction = faction ?? 0; // 0=passive, 1-6=faction city, 255=hostile
        this.hX = 0;
        this.hY = 0;
        this.currentHealth = 0;
        this.initialHealth = 0;
        this.equipments = equipments || null;
        this.spells = spells || null;
        this.items = null;
        this.mounted = false;
        this.detectedAt = Date.now();
        this.lastUpdateTime = Date.now();
    }

    touch() {
        this.lastUpdateTime = Date.now();
    }

    setMounted(mounted) {
        this.mounted = mounted;
    }

    isHostile() {
        return this.faction === 255;
    }

    isPassive() {
        return this.faction === 0;
    }

    isFactionPlayer() {
        return this.faction >= 1 && this.faction <= 6;
    }

    // Equipment slots: 0-4=combat, 5=Cape, 6=Mount, 7=Bag, 8=Food
    getAverageItemPower() {
        // Safety check: ensure equipments is an array
        if (!this.equipments || !Array.isArray(this.equipments) || this.equipments.length === 0) {
            return null;
        }

        // Wait for database to load
        const itemsDB = window.itemsDatabase;
        if (!itemsDB) {
            return null; // Database not loaded yet
        }

        // Filter combat equipment slots (exclude Cape=5, Mount=6, Bag=7)
        // Slots 0-4 (MainHand, OffHand, Head, Chest, Shoes) + Food=8
        const combatSlots = this.equipments.filter((itemId, index) => {
            return (index <= 4 || index === 8) && itemId && itemId > 0;
        });

        if (combatSlots.length === 0) return null;

        // Lookup actual itempower from database
        let totalPower = 0;
        let validItems = 0;

        for (const itemId of combatSlots) {
            const item = itemsDB.getItemById(itemId);
            if (item && item.itempower > 0) {
                totalPower += item.itempower;
                validItems++;
            }
        }

        return validItems > 0 ? Math.round(totalPower / validItems) : null;
    }
}

export class PlayersHandler {
    constructor() {
        this.playersList = [];
        this.localPlayer = new Player();
        this.lastFlashAt = 0;
        this.FLASH_DURATION_MS = 300;
        this.alertedThreatIds = new Set();
        this._audioCtx = null;
        this._soundBuffer = null;
        this._soundBufferLoading = null;
        this._setupAudioUnlock();
        this._warnIfSoundBlocked();
        this._warnIfMapUnknown();
    }

    // Opened mid-map, the radar has no zone until the next map change. Alerting anyway
    // fires on every flagged player inside a city, so stay quiet and say it on screen.
    _currentPvpType() {
        return window.currentMapId ? zonesDatabase.getPvpType(window.currentMapId) : 'safe';
    }

    _warnIfMapUnknown() {
        if (typeof document === 'undefined' || !document.getElementById('drawCanvas')) return;
        setTimeout(() => {
            if (window.currentMapId) return;
            const warning = document.createElement('div');
            warning.id = 'mapUnknownWarning';
            warning.style.cssText = 'position:fixed;top:72px;left:50%;transform:translateX(-50%);z-index:9998;'
                + 'background:#b91c1c;color:#fff;padding:10px 16px;border-radius:8px;font-weight:600';
            warning.textContent = 'Alerta de PK desligado: mapa desconhecido. Troque de mapa uma vez no jogo para ligar.';
            document.body.appendChild(warning);
            const timer = setInterval(() => {
                if (!window.currentMapId) return;
                clearInterval(timer);
                warning.remove();
            }, 500);
        }, 1000);
    }

    // Browsers keep audio suspended until the page gets a click or key press, and that
    // resets on every reload. Say so on screen instead of failing on the first PK.
    _warnIfSoundBlocked() {
        if (typeof document === 'undefined') return;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC || !document.getElementById('drawCanvas')) return;
        this._audioCtx = this._audioCtx || new AC();
        this._loadSound(this._audioCtx);
        setTimeout(() => {
            const ctx = this._audioCtx;
            if (ctx.state === 'running' || !settingsSync.getBool('settingSound')) return;
            const warning = document.createElement('button');
            warning.id = 'soundBlockedWarning';
            warning.type = 'button';
            warning.className = 'btn btn-error';
            warning.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:9999';
            warning.textContent = 'Som do alerta bloqueado pelo navegador. Clique aqui para ativar.';
            ctx.addEventListener('statechange', () => {
                if (ctx.state === 'running') warning.remove();
            });
            document.body.appendChild(warning);
        }, 1000);
    }

    _loadSound(ctx) {
        if (this._soundBuffer || this._soundBufferLoading) return;
        this._soundBufferLoading = fetch('/sounds/player.mp3')
            .then(r => r.arrayBuffer())
            .then(b => ctx.decodeAudioData(b))
            .then(buf => { this._soundBuffer = buf; })
            .catch(err => {
                this._soundBufferLoading = null;
                window.logger?.debug(CATEGORIES.PLAYERS, 'audio_decode_error', {error: err?.message});
            });
    }

    _setupAudioUnlock() {
        if (typeof document === 'undefined') return;
        const unlock = () => {
            try {
                const AC = window.AudioContext || window.webkitAudioContext;
                if (!AC) return;
                this._audioCtx = this._audioCtx || new AC();
                if (this._audioCtx.state === 'suspended') this._audioCtx.resume();
            } catch {
                // ignore
            }
        };
        document.addEventListener('pointerdown', unlock);
        document.addEventListener('keydown', unlock);
    }

    playThreatSound() {
        const boost = settingsSync.getNumber('settingSoundBoost', 6);
        try {
            if (this._playBoostedSound(boost)) return;
        } catch (err) {
            window.logger?.debug(CATEGORIES.PLAYERS, 'audio_boost_error', {error: err?.message});
        }

        try {
            const audio = new Audio('/sounds/player.mp3');
            audio.volume = 1.0;
            audio.play().catch((err) => {
                window.logger?.debug(CATEGORIES.PLAYERS, 'audio_blocked', {error: err?.message});
            });
        } catch (err) {
            window.logger?.debug(CATEGORIES.PLAYERS, 'audio_error', {error: err?.message});
        }
    }

    _playBoostedSound(boost) {
        if (typeof window === 'undefined') return false;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return false;

        this._audioCtx = this._audioCtx || new AC();
        const ctx = this._audioCtx;
        if (!this._soundBuffer) {
            this._loadSound(ctx);
            return false;
        }
        // A suspended context accepts start() and plays nothing: let the caller fall back.
        if (ctx.state !== 'running') {
            ctx.resume();
            return false;
        }

        const src = ctx.createBufferSource();
        src.buffer = this._soundBuffer;
        const gain = ctx.createGain();
        gain.gain.value = Math.max(1, Number(boost) || 1);
        src.connect(gain).connect(ctx.destination);
        src.start(0);
        return true;
    }

    _emitThreatAlert(player) {
        if (!player) return;

        const pvpType = this._currentPvpType();
        if (!this.isPlayerThreat(player.faction, pvpType, player.guildName)) return;

        if (this.alertedThreatIds.has(player.id)) return;
        this.alertedThreatIds.add(player.id);

        if (settingsSync.getBool('settingFlash')) this.triggerScreenFlash();
        if (settingsSync.getBool('settingSound')) this.playThreatSound();
        // The radar can't draw where this player is (Albion encrypts other
        // players' move packets — see PlayersDrawing.invalidate), so the toast
        // is the one channel that can carry actual identity, not just "someone
        // is near": nickname/guild survive even if the flash/sound are missed
        // or disabled, and it self-dismisses instead of piling up.
        this._showThreatToast(player, pvpType);
    }

    _showThreatToast(player, pvpType) {
        if (typeof window === 'undefined' || !window.toast) return;
        const who = player.guildName ? `${player.nickname} [${player.guildName}]` : player.nickname;
        const severe = pvpType === 'black';
        window.toast.show(
            `${severe ? '☠️' : '⚠️'} ${player.isFactionPlayer() && !severe ? 'Facção inimiga' : 'Jogador hostil detectado'}: ${who || 'desconhecido'}`,
            severe ? 'error' : 'warning',
            severe ? 6000 : 4000
        );
    }

    handleThreatMovement(id) {
        const player = this.playersList.find(p => p.id === id);
        if (!player) return;
        // Movement proves the player is still around; without this the stale cleanup
        // forgot people in plain sight, and a later PK flag had nobody to match.
        player.touch();
        this._emitThreatAlert(player);
    }

    triggerScreenFlash() {
        this.lastFlashAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        if (typeof document === 'undefined') return;
        const flash = document.createElement('div');
        flash.className = 'fixed inset-0 bg-error/60 pointer-events-none z-[9999] transition-opacity duration-300';
        document.body.appendChild(flash);
        requestAnimationFrame(() => { flash.style.opacity = '0'; });
        setTimeout(() => flash.remove(), this.FLASH_DURATION_MS);
    }

    isPlayerThreat(faction, pvpType, guildName) {
        if (pvpType === 'safe') return false;

        // Guildmates show a blue (friendly) nameplate and aren't attackable by you
        // regardless of zone — confirmed live: window.localPlayerGuild is captured
        // from the JoinFinished response (see EventRouter.handleJoinResponse), and a
        // guildmate ("GabiDimi", guild "Candangagem" — the user's own guild) was
        // alerting as hostile in a red zone before this check existed.
        if (guildName && window.localPlayerGuild && guildName === window.localPlayerGuild) {
            return false;
        }

        // @reverted 2026-09-12: an earlier change here treated red zones the same as
        // black (any player = threat, no PK flag needed), reasoning from a session
        // where 900+ red-zone detections never showed faction===255. That reasoning
        // was wrong — confirmed live by the user with zero PKs active in-game and the
        // radar still alerting on nearly every player: red zones are NOT unconditional
        // full-loot like black. faction===255 (the PK/hostile flag) is the correct,
        // and only, signal for red (and yellow) — being a different guild/faction is
        // completely normal there and never means danger by itself.
        if (pvpType === 'black') return true;
        if (faction === 255) return true;
        // Faction warfare: while we carry a city flag, players flagged for another city
        // can attack us. Unflagged, they cannot, so they stay silent.
        const mine = window.localPlayerFaction;
        return mine >= 1 && mine <= 6 && faction >= 1 && faction <= 6 && faction !== mine;
    }

    updateItems(id, Parameters) {
        // eslint-disable-next-line no-useless-assignment
        let items = null;
        try {
            items = Parameters[2];
        } catch (error) {
            window.logger?.warn(CATEGORIES.PLAYERS, 'UpdateItems_Failed', {
                playerId: id,
                error: error?.message
            });
            items = null;
        }

        if (items != null) {
            const player = this.playersList.find(p => p.id === id);
            if (player) {
                player.items = items;
                player.touch();
            }
        }
    }

    handleNewPlayerEvent(id, Parameters) {
        // 🔍 Check if player detection is enabled
        if (!settingsSync.getBool('settingShowPlayers')) {
            return 2; // Skip detection if disabled
        }

        const nickname = Parameters[1];
        const guildName = Parameters[8];
        const faction = Parameters[53] ?? 0; // 0=passive, 1-6=faction, 255=hostile
        const allianceName = Parameters[51] || null;
        const equipments = Parameters[40] || null;
        const spells = Parameters[43] || null;

        const existingPlayer = this.playersList.find(player => player.id === id);
        if (existingPlayer) {
            existingPlayer.nickname = nickname;
            existingPlayer.guildName = guildName;
            existingPlayer.allianceName = allianceName;
            if (equipments) existingPlayer.equipments = equipments;
            if (spells) existingPlayer.spells = spells;
            this._setFaction(existingPlayer, faction);
            existingPlayer.touch();
        } else if (this.playersList.length < TRACKING_CAP) {
            const player = new Player(0, 0, id, nickname, guildName, faction, allianceName, equipments, spells);
            this.playersList.push(player);
        }

        const pvpType = this._currentPvpType();
        const isThreat = this.isPlayerThreat(faction, pvpType, guildName);

        window.logger?.info(CATEGORIES.PLAYERS, 'PlayerDetected', {
            id,
            nickname,
            guild: guildName,
            alliance: allianceName,
            faction,
            pvpType,
            isThreat,
            playersCount: this.playersList.length
        });

        if (isThreat) {
            this._emitThreatAlert(this.playersList.find(p => p.id === id));
        }

        return 2;
    }

    handleMountedPlayerEvent(id, parameters) {
        let ten = parameters[10];

        let mounted = parameters[11];

        if (mounted == "true" || mounted == true) {
            this.updatePlayerMounted(id, true);
        } else if (ten == "-1") {
            this.updatePlayerMounted(id, true);
        } else {
            this.updatePlayerMounted(id, false);
        }
    }

    updateLocalPlayerNextPosition(_posX, _posY) {
        // TODO: Implement update local player next position
        throw new Error('Not implemented');
    }

    updatePlayerMounted(id, mounted) {
        const player = this.playersList.find(p => p.id === id);
        if (player) {
            player.setMounted(mounted);
            player.touch();
        }
    }

    removePlayer(id) {
        this.playersList = this.playersList.filter(player => player.id !== id);
        this.alertedThreatIds.delete(id);
    }

    updateLocalPlayerPosition(posX, posY) {
        this.localPlayer.posX = posX;
        this.localPlayer.posY = posY;
    }

    UpdatePlayerHealth(Parameters) {
        // 🐛 DEBUG: Log player health updates
        const allParams = {};
        for (let key in Parameters) {
            if (Parameters.hasOwnProperty(key)) {
                allParams[`param[${key}]`] = Parameters[key];
            }
        }

        window.logger?.debug(CATEGORIES.PLAYERS, 'health_update_detail', {
            playerId: Parameters[0],
            params2_currentHP: Parameters[2],
            params3_maxHP: Parameters[3],
            hpPercentage: Parameters[3] ? Math.round((Parameters[2] / Parameters[3]) * 100) + '%' : 'N/A',
            allParameters: allParams,
            parameterCount: Object.keys(Parameters).length
        });

        const uPlayer = this.playersList.find(player => player.id === Parameters[0]);

        if (!uPlayer) return;

        uPlayer.currentHealth = Parameters[2];
        uPlayer.initialHealth = Parameters[3];
        uPlayer.touch();
    }

    UpdatePlayerLooseHealth(Parameters) {
        const uPlayer = this.playersList.find(player => player.id === Parameters[0]);

        if (!uPlayer) return;

        uPlayer.currentHealth = Parameters[3];
        uPlayer.touch();
    }

    Clear() {
        this.playersList = [];
        this.alreadyIgnoredPlayers = [];
        this.alertedThreatIds.clear();
    }

    _setFaction(player, faction) {
        // Dropping the flag re-arms the alert for the next time they turn hostile.
        if (faction !== player.faction) this.alertedThreatIds.delete(player.id);
        player.faction = faction;
    }

    updatePlayerFaction(id, newFaction) {
        if (id === window.localPlayerId) {
            // Our own flag changed: who counts as an enemy changed with it, so re-arm
            // and re-check everyone already around us.
            window.localPlayerFaction = newFaction >= 1 && newFaction <= 6 ? newFaction : 0;
            this.alertedThreatIds.clear();
            for (const p of this.playersList) this._emitThreatAlert(p);
            return;
        }
        let player = this.playersList.find(p => p.id === id);
        if (!player) {
            // Someone we lost track of just turned hostile: alert without a name rather
            // than stay silent. Our own flag change also arrives here, so skip that one.
            if (newFaction !== 255) return;
            if (!settingsSync.getBool('settingShowPlayers')) return;
            player = new Player(0, 0, id, null, null, 0, null, null, null);
            this.playersList.push(player);
        }

        const pvpTypeNow = this._currentPvpType();
        const wasHostile = this.isPlayerThreat(player.faction, pvpTypeNow, player.guildName);
        this._setFaction(player, newFaction);
        player.touch();

        // Trigger alert if player BECAME hostile
        if (!wasHostile && this.isPlayerThreat(player.faction, pvpTypeNow, player.guildName)) {
            this.triggerHostileAlert(player);
        }
    }

    triggerHostileAlert(player) {
        const pvpType = this._currentPvpType();
        if (!this.isPlayerThreat(player.faction, pvpType, player.guildName)) return;

        this._emitThreatAlert(player);

        window.logger?.info(CATEGORIES.PLAYERS, 'PlayerBecameHostile', {
            id: player.id,
            nickname: player.nickname,
            faction: player.faction,
            pvpType
        });
    }

    /**
     * Remove players not updated for a given time period
     * @param {number} maxAgeMs - Maximum age in milliseconds (default: 5 minutes for players)
     * @returns {number} - Number of players removed
     */
    cleanupStaleEntities(maxAgeMs = 300000) {
        const now = Date.now();
        const before = this.playersList.length;

        this.playersList = this.playersList.filter(player =>
            (now - player.lastUpdateTime) < maxAgeMs
        );

        const removed = before - this.playersList.length;
        if (removed > 0) {
            window.logger?.debug(CATEGORIES.PLAYERS, 'cleanup', {removed, maxAgeMs});
        }
        return removed;
    }

    /**
     * Enforce maximum list size (already enforced in handleNewPlayerEvent, but this is explicit)
     * @param {number} maxSize - Maximum players (default: 50)
     * @returns {number} - Number of players removed
     */
    enforceMaxSize(maxSize = 50) {
        if (this.playersList.length <= maxSize) return 0;

        // Sort by lastUpdateTime (oldest first) and keep newest
        this.playersList.sort((a, b) => b.lastUpdateTime - a.lastUpdateTime);
        const removed = this.playersList.length - maxSize;
        this.playersList = this.playersList.slice(0, maxSize);

        window.logger?.debug(CATEGORIES.PLAYERS, 'max_size_enforced', {removed});
        return removed;
    }

    /**
     * Get current list size for monitoring
     * @returns {number}
     */
    getSize() {
        return this.playersList.length;
    }

    /**
     * Get filtered players based on type settings (zone-aware)
     * In blackzone, ALL players are threats - filter uses showDangerous setting
     * @returns {Player[]} - Filtered list of players
     */
    getFilteredPlayers() {
        const showPassive = settingsSync.getBool('settingPassivePlayers', true);
        const showFaction = settingsSync.getBool('settingFactionPlayers', true);
        const showDangerous = settingsSync.getBool('settingDangerousPlayers', true);

        const pvpType = this._currentPvpType();

        const visible = this.playersList.filter(player => {
            // In blackzone, ALL players are threats - use showDangerous setting
            if (pvpType === 'black') {
                return showDangerous;
            }

            // In other zones, filter based on player's internal faction
            if (player.isPassive()) return showPassive;
            if (player.isFactionPlayer()) return showFaction;
            return showDangerous;
        });

        const maxPlayers = Math.min(100, settingsSync.getNumber('settingMaxPlayersDisplay', 50));
        if (visible.length <= maxPlayers) return visible;
        // Over the limit, hostiles keep their place in the list.
        return visible
            .sort((a, b) => Number(b.isHostile()) - Number(a.isHostile()))
            .slice(0, maxPlayers);
    }

    getPlayersByType() {
        const filtered = this.getFilteredPlayers();
        const pvpType = this._currentPvpType();

        // In blackzone, ALL players are threats
        if (pvpType === 'black') {
            return {
                hostile: filtered,
                faction: [],
                passive: []
            };
        }

        return {
            hostile: filtered.filter(p => p.isHostile()),
            faction: filtered.filter(p => p.isFactionPlayer()),
            passive: filtered.filter(p => p.isPassive())
        };
    }

    getThreatPlayers() {
        const pvpType = this._currentPvpType();
        return this.playersList.filter(p => this.isPlayerThreat(p.faction, pvpType, p.guildName));
    }
}