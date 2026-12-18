import 'dotenv/config';
import { Client, Collection, GatewayIntentBits } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';

import config from './config/application.js';
import { initializeDatabase } from './utils/database.js';
import { getGuildConfig } from './services/config/guildConfig.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';

class TitanBot extends Client {
  constructor() {
    super({
      intents: [
        
        GatewayIntentBits.Guilds,                        
        GatewayIntentBits.GuildMembers,                 

        GatewayIntentBits.GuildMessages,                
        GatewayIntentBits.GuildMessageReactions,        
        GatewayIntentBits.MessageContent,               
        GatewayIntentBits.DirectMessages,

        GatewayIntentBits.GuildVoiceStates,             

        GatewayIntentBits.GuildBans,                    
      ],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new Collection();
    this.db = null;
    this.rest = new REST({ version: '10' }).setToken(config.bot.token);
  }

  async start() {
    try {
      startupLog('Starting TitanBot...');
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      startupLog('Initializing database...');
      const dbInstance = await initializeDatabase();
      this.db = dbInstance.db;

      // Check database status and report
      const dbStatus = this.db.getStatus();
      if (dbStatus.isDegraded) {
        logger.warn('');
        logger.warn('╔═══════════════════════════════════════════════════════╗');
        logger.warn('║ ⚠️  DATABASE RUNNING IN DEGRADED MODE                 ║');
        logger.warn('║                                                       ║');
        logger.warn('║ Connection: In-Memory Storage (PostgreSQL unavailable)║');
        logger.warn('║ Data Persistence: DISABLED - data lost on restart    ║');
        logger.warn('║ Action Required: Fix PostgreSQL and restart bot      ║');
        logger.warn('╚═══════════════════════════════════════════════════════╝');
        logger.warn('');
      } else {
        startupLog(`✅ Database Status: ${dbStatus.connectionType} (fully operational)`);
      }
      
      startupLog('Starting web server...');
      this.startWebServer();
      
      startupLog('Loading commands...');
      await loadCommands(this);
      startupLog(`Commands loaded: ${this.commands.size}`);
      
      startupLog('Loading handlers...');
      await this.loadHandlers();
      startupLog('Handlers loaded');

      initializeMusic(this);
      
      startupLog('Logging into Discord...');
      await this.login(this.config.bot.token);
      startupLog('Discord login successful');
      
      startupLog('Registering slash commands globally...');
      await this.registerCommands();
      startupLog('Slash commands registration complete');
      
      const databaseMode = dbStatus.isDegraded
        ? 'Optional in-memory mode (data resets after restart)'
        : 'Connected (persistent data enabled)';
      const handlerSummary = `${this.buttons.size} buttons, ${this.selectMenus.size} menus, ${this.modals.size} modals`;
      startupLog(
        `ONLINE ✅ | ${this.commands.size} commands loaded | ${handlerSummary} | Database: ${databaseMode}`
      );
      
      this.setupCronJobs();
    } catch (error) {
      logger.error('Failed to start bot:', error);
      process.exit(1);
    }
  }

  startWebServer() {
    const app = express();
    const configuredPort = Number(this.config.api?.port || process.env.PORT || 3000);
    const maxPortRetryAttempts = Number(process.env.PORT_RETRY_ATTEMPTS || 5);
    const host = process.env.WEB_HOST || '0.0.0.0';
    const corsOrigin = this.config.api?.cors?.origin || '*';
    
    app.use((req, res, next) => {
      const allowedOrigins = Array.isArray(corsOrigin) ? corsOrigin : [corsOrigin];
      const origin = req.headers.origin;
      
      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        res.header('Access-Control-Allow-Origin', origin || '*');
      }
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      
      if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
      }
      next();
    });

    const requestCounts = new Map();
    const windowMs = this.config.api?.rateLimit?.windowMs || 60000;
    const maxRequests = this.config.api?.rateLimit?.max || 100;
    
    app.use((req, res, next) => {
      const ip = req.ip;
      const now = Date.now();
      const windowStart = now - windowMs;
      
      if (!requestCounts.has(ip)) {
        requestCounts.set(ip, []);
      }
      
      const times = requestCounts.get(ip).filter(t => t > windowStart);
      
      if (times.length >= maxRequests) {
        return res.status(429).json({ error: 'Too many requests' });
      }
      
      times.push(now);
      requestCounts.set(ip, times);
      next();
    });

    app.get('/health', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: 'unknown' };
      const status = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        database: {
          connected: dbStatus.connectionType !== 'none',
          degraded: dbStatus.isDegraded,
          type: dbStatus.connectionType
        }
      };
      res.status(200).json(status);
    });

    app.get('/ready', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      const isReady = this.isReady() && !dbStatus.isDegraded;

      const metrics = {
        guildCount: this.guilds?.cache?.size ?? 0,
        commandCount: this.commands?.size ?? 0,
        database: {
          mode: dbStatus.connectionType,
          degraded: dbStatus.isDegraded,
          degradedReason: dbStatus.degradedReason ?? null,
        },
        schemaVersion: EXPECTED_SCHEMA_VERSION,
        schemaLabel: EXPECTED_SCHEMA_LABEL,
      };

      if (isReady) {
        return res.status(200).json({
          ready: true,
          message: 'Bot is ready',
          metrics,
        });
      }

      res.status(503).json({
        ready: false,
        reason: !this.isReady() ? 'Bot not Ready' : 'Database degraded',
        metrics,
      });
    });

    app.get('/', (req, res) => {
      res.status(200).json({ 
        message: 'TitanBot System Online',
        version: pkg.version,
        timestamp: new Date().toISOString()
      });
    });

    const startServer = (port, attempt = 0) => {
      let hasStartedListening = false;
      const server = app.listen(port, host, () => {
        hasStartedListening = true;
        this.webServer = server;
        startupLog(`✅ Web Server running on ${host}:${port}`);
        startupLog(`Health endpoint: http://${host}:${port}/health`);
        startupLog(`Ready endpoint: http://${host}:${port}/ready`);
      });

      server.on('error', (error) => {
        const errorCode = error?.code || 'UNKNOWN_ERROR';
        const errorMessage = error?.message || 'Unknown server error';

        if (!hasStartedListening && errorCode === 'EADDRINUSE' && attempt < maxPortRetryAttempts) {
          const nextPort = port + 1;
          startupLog(`Port ${port} is already in use. Trying port ${nextPort}...`);
          setTimeout(() => startServer(nextPort, attempt + 1), 250);
          return;
        }

        if (hasStartedListening && errorCode === 'EADDRINUSE') {
          logger.warn(`Web server reported a duplicate bind warning on ${host}:${port}, but the bot remains online.`);
          return;
        }

        logger.error(`❌ Web server error on port ${port} (${errorCode}): ${errorMessage}`);

        if (!hasStartedListening) {
          process.exit(1);
        }
      });
    };

    startServer(configuredPort, 0);
  }

  setupCronJobs() {
    cron.schedule('0 6 * * *', runSafeTask('birthday_check', () => checkBirthdays(this)));
    cron.schedule('* * * * *', runSafeTask('giveaway_check', () => checkGiveaways(this)));
    cron.schedule('*/15 * * * *', runSafeTask('counter_update', () => this.updateAllCounters()));
  }

  async updateAllCounters() {
    if (!this.db) {
      logger.warn('Database not available for counter updates');
      return;
    }
    
    for (const [guildId, guild] of this.guilds.cache) {
      try {
        const counters = await getServerCounters(this, guildId);
        const validCounters = [];
        const orphanedCounters = [];
        
        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            const channel = guild.channels.cache.get(counter.channelId);
            if (channel) {
              validCounters.push(counter);
              await updateCounter(this, guild, counter);
            } else {
              orphanedCounters.push(counter);
              logger.info(`Removing orphaned counter ${counter.id} (type: ${counter.type}, deleted channel: ${counter.channelId}) from guild ${guildId}`);
            }
          }
        }
        
        // Save cleaned counters if any were orphaned
        // Save cleaned counters if any were orphaned
        if (orphanedCounters.length > 0) {
          await saveServerCounters(this, guildId, validCounters);
          logger.info(`Cleaned up ${orphanedCounters.length} orphaned counter(s) from guild ${guildId} during scheduled update`);
        }
      } catch (error) {
        logger.error(`Error updating counters for guild ${guildId}:`, error);
      }
    }
  }

  async loadHandlers() {
    startupLog('Loading handlers...');
    const handlers = [
      { path: 'events', type: 'default', required: true },
      { path: 'interactions', type: 'default', required: true }
    ];

    for (const handler of handlers) {
      try {
        startupLog(`Loading handler: ${handler.path}`);
        const module = await import(`./handlers/loaders/${handler.path}.js`);
        const loaderFn = handler.type.startsWith('named:')
          ? module[handler.type.split(':')[1]]
          : module.default;

        if (typeof loaderFn === 'function') {
          await loaderFn(this);
          startupLog(`✅ Loaded ${handler.path}`);
        } else {
          throw new Error(`Invalid loader export from ${handler.path}`);
        }
      } catch (error) {
        if (handler.required) {
          logger.error(`❌ Failed to load required handler ${handler.path}:`, error.message);
          throw error;
        } else if (error.code !== 'MODULE_NOT_FOUND') {
          logger.warn(`⚠️  Failed to load optional handler ${handler.path}:`, error.message);
        }
      }
    }
  }

  async registerCommands() {
    try {
      await registerSlashCommands(this, { clientId: this.config.bot.clientId });
    } catch (error) {
      logger.error('Error registering commands:', error);
    }
  }

  async shutdown(reason = 'UNKNOWN') {
    shutdownLog(`Bot is shutting down (${reason})...`);
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(`🛑 Graceful Shutdown Initiated (${reason})`);
    logger.info(`${'='.repeat(60)}`);

    try {
      
      logger.info('Stopping cron jobs...');
      cron.getTasks().forEach(task => task.stop());
      logger.info('✅ Cron jobs stopped');

      logger.info('Stopping music players...');
      await shutdownMusic(this);
      logger.info('✅ Music players stopped');

      if (this.webServer) {
        logger.info('Closing web server...');
        await new Promise((resolve) => this.webServer.close(resolve));
        logger.info('✅ Web server closed');
      }

      // Close database connection
      // Close database connection
      if (this.db && this.db.db) {
        logger.info('Closing database connection...');
        try {
          if (this.db.db.pool) {
            await this.db.db.pool.end();
            logger.info('✅ Database connection closed');
          }
        } catch (error) {
          logger.warn('Error closing database pool:', error.message);
        }
      }

      logger.info('Destroying Discord client...');
      if (this.isReady()) {
        try {
          this.destroy();
          logger.info('✅ Discord client destroyed');
        } catch (error) {

          logger.warn('Discord client destroy warning (non-critical):', error.message);
        }
      }

      logger.info('✅ Graceful shutdown complete');
  shutdownLog('Bot stopped successfully.');
      process.exit(0);
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
      process.exit(1);
    }
  }
}

try {
  const bot = new TitanBot();
  
  const setupShutdown = () => {
    process.on('SIGTERM', () => bot.shutdown('SIGTERM'));
    process.on('SIGINT', () => bot.shutdown('SIGINT'));
    
    process.on('uncaughtException', (error) => {
      // Process state may be corrupt after an uncaught throw; log and shut down cleanly.
      handleTaskError('uncaught_exception', error, { fatal: true });
      bot.shutdown('UNCAUGHT_EXCEPTION');
    });

    process.on('unhandledRejection', (reason) => {
      const code = reason?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction rejection:', reason?.message || reason);
        return;
      }
      if (reason?.message?.includes('Queue is empty')) {
        return;
      }

      // A stray rejection is a bug to fix, not a reason to take the bot down.
      // Log loudly with full context; the central task handler categorizes it.
      handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
        errorCode: ErrorCodes.UNHANDLED_REJECTION,
      });
    });
  };
  
  setupShutdown();
  bot.start().catch((error) => {
    logger.error('Fatal error during bot startup:', error);
    bot.shutdown('STARTUP_ERROR');
  });
} catch (error) {
  logger.error('Fatal error during bot startup:', error);
  process.exit(1);
}
// === CUSTOM MULTI-HOST LINEUP & BACKUP SYSTEM ===
const { 
  EmbedBuilder: LineupEmbed, 
  ActionRowBuilder: LineupRow, 
  ButtonBuilder: LineupBtn, 
  ButtonStyle: LineupStyle 
} = await import('discord.js');

// 1. Paste your Host Role ID and Trial Host Role ID inside the quotes below
const HOST_ROLE_IDS = [
  '<@&1582888858671128698>',
  '<@&1582901774489227458>'
];

const activeHostings = new Map();

function getHostingData(channelId) {
  if (!activeHostings.has(channelId)) {
    activeHostings.set(channelId, {
      hostId: null,
      locked: true,
      lineupMessageId: null,
      backupMessageId: null,
      lineup: { daniela: null, lara: null, megan: null, sophia: null, yoonchae: null },
      backups: []
    });
  }
  return activeHostings.get(channelId);
}

function buildLineupRows(data) {
  const isDisabled = (member) => data.locked || data.lineup[member] !== null;
  const getLabel = (name, key) => data.lineup[key] !== null ? `${name} ✓` : name;

  const row1 = new LineupRow().addComponents(
    new LineupBtn().setCustomId('claim_daniela').setLabel(getLabel('Daniela', 'daniela')).setStyle(LineupStyle.Secondary).setDisabled(isDisabled('daniela')),
    new LineupBtn().setCustomId('claim_lara').setLabel(getLabel('Lara', 'lara')).setStyle(LineupStyle.Secondary).setDisabled(isDisabled('lara')),
    new LineupBtn().setCustomId('claim_megan').setLabel(getLabel('Megan', 'megan')).setStyle(LineupStyle.Secondary).setDisabled(isDisabled('megan'))
  );

  const row2 = new LineupRow().addComponents(
    new LineupBtn().setCustomId('claim_sophia').setLabel(getLabel('Sophia', 'sophia')).setStyle(LineupStyle.Secondary).setDisabled(isDisabled('sophia')),
    new LineupBtn().setCustomId('claim_yoonchae').setLabel(getLabel('Yoonchae', 'yoonchae')).setStyle(LineupStyle.Secondary).setDisabled(isDisabled('yoonchae'))
  );
  if ('manon' in data.lineup) {
    row2.addComponents(
      new LineupBtn().setCustomId('claim_manon').setLabel(getLabel('Manon', 'manon')).setStyle(LineupStyle.Secondary).setDisabled(isDisabled('manon'))
    );
  }

  return [row1, row2];
}

function buildBackupRow(data) {
  const isFull = data.backups.length >= 5;
  const label = isFull ? 'BACKUP FULL (5/5)' : `BACKUP (${data.backups.length}/5)`;

  return [
    new LineupRow().addComponents(
      new LineupBtn()
        .setCustomId('claim_backup_btn')
        .setLabel(label)
        .setStyle(LineupStyle.Secondary)
        .setDisabled(data.locked || isFull)
    )
  ];
}

async function setThreadLockState(channel, data, shouldLock) {
  data.locked = shouldLock;

  if (channel.isThread()) {
    try {
      await channel.setLocked(shouldLock);
    } catch (err) {
      console.error('Could not lock/unlock thread:', err);
    }
  }

  if (data.lineupMessageId) {
    try {
      const lineupMsg = await channel.messages.fetch(data.lineupMessageId);
      await lineupMsg.edit({ components: buildLineupRows(data) });
    } catch (err) {}
  }
  if (data.backupMessageId) {
    try {
      const backupMsg = await channel.messages.fetch(data.backupMessageId);
      await backupMsg.edit({ components: buildBackupRow(data) });
    } catch (err) {}
  }
}

async function sendFinalLineup(channel, data) {
  const formatUser = (id) => id ? `<@${id}>` : '*unclaimed*';
  const manonLine = ('manon' in data.lineup) ? `\n<:manon_dream_charm:1582941950275747961> manon: ${formatUser(data.lineup.manon)}` : '';

  const finalMessage = 
`<@${data.hostId}>
**LINE UP**
<:daniela_dream_charm:1582941987819233320> daniela: ${formatUser(data.lineup.daniela)}
<:lara_dream_charm:1582942005821054976> lara: ${formatUser(data.lineup.lara)}
<:megan_dream_charm:1582942017980465152> megan: ${formatUser(data.lineup.megan)}
<:sophia_dream_charm:1582941969301373048> sophia: ${formatUser(data.lineup.sophia)}
<:yoonchae_dream_charm:1582942033625219132> yoonchae: ${formatUser(data.lineup.yoonchae)}${manonLine}`;

  await channel.send(finalMessage);
}


function registerLineupSystem(discordClient) {
  discordClient.on('messageCreate', async (message) => {
    if (message.author.bot || !message.guild) return;

     const lineupCommands = ['!startlineup', '!startlineup6', '!startbackup', '!postlineup','!postbackup', '!open', '!close'];

    if (!lineupCommands.includes(message.content)) return;

    const isHost = HOST_ROLE_IDS.some(id => message.member.roles.cache.has(id)) || message.member.permissions.has('Administrator');
    if (!isHost) {
      return message.reply('Only hosts can use this command!');
    }
    await message.delete().catch(() => {});

    const data = getHostingData(message.channel.id);

    if (message.content === '!open') {
      await setThreadLockState(message.channel, data, false);
      const reply = await message.channel.send('🔓 **Claiming is now OPEN!** Pick your roles below.');
      setTimeout(() => reply.delete().catch(() => {}), 4000);
      return;
    }

    if (message.content === '!close') {
      await setThreadLockState(message.channel, data, true);
      const reply = await message.channel.send('🔒 **Claiming is now CLOSED.**');
      setTimeout(() => reply.delete().catch(() => {}), 4000);
      return;
    }

            if (message.content === '!startlineup' || message.content === '!startlineup6') {
      data.hostId = message.author.id;
      data.locked = true;
      data.lineup = (message.content === '!startlineup6')
        ? { daniela: null, lara: null, megan: null, sophia: null, yoonchae: null, manon: null }
        : { daniela: null, lara: null, megan: null, sophia: null, yoonchae: null };


      const embed = new LineupEmbed()
        .setTitle('CLAIM YOUR ROLE BELOW')
        .setDescription('click a button below to claim a member! each button can only be clicked once, so choose wisely')
             .setImage(message.content === '!startlineup6'
        ? 'https://files.catbox.moe/769rsw.png'
        : 'https://files.catbox.moe/bebwz0.jpeg')
        .setFooter({ text: 'if you see "interaction failed," it means the bot has received its maximum amount of clicks for your preferred member and is processing it.' })
        .setColor('#2b2d31');

      const sentMsg = await message.channel.send({ embeds: [embed], components: buildLineupRows(data) });
      data.lineupMessageId = sentMsg.id;

      await setThreadLockState(message.channel, data, true);
    }

    if (message.content === '!startbackup') {
      if (!data.hostId) data.hostId = message.author.id;
      data.locked = true;
      data.backups = [];

      const embed = new LineupEmbed()
        .setTitle('CLAIM BACKUPS HERE')
        .setDescription('didn\'t get a role in the member claiming? try for a backup spot!')
        .setImage('https://files.catbox.moe/aa8l01.jpeeg')
        .setFooter({ text: 'if you see "interaction failed," it means the bot has received its maximum amount of clicks for your preferred member and is processing it.' })
        .setColor('#2b2d31');

      const sentMsg = await message.channel.send({ embeds: [embed], components: buildBackupRow(data) });
      data.backupMessageId = sentMsg.id;

      await setThreadLockState(message.channel, data, true);
    }

    if (message.content === '!postlineup') {
      await sendFinalLineup(message.channel, data);
    }
    // Paste these 5 lines right below !postlineup:
    if (message.content === '!postbackup') {
      const backupMentions = data.backups.length > 0 ? data.backups.map(id => `<@${id}>`).join('\n') : '*unclaimed*';
      await message.channel.send(`<@${data.hostId}>\n**BACKUP**\n${backupMentions}`);
    }
    });
  discordClient.on('messageReactionAdd', async (reaction, user) => {
    if (user.bot) return;
    const channel = reaction.message.channel;
    if (!activeHostings.has(channel.id)) return;

    const data = activeHostings.get(channel.id);
    if (data.locked) {
      try {
        await reaction.users.remove(user.id);
      } catch (err) {}
    }
  });

  discordClient.on('interactionCreate', async (interaction) => {
    if (!interaction.isButton()) return;
    const data = getHostingData(interaction.channel.id);

    if (interaction.customId === 'claim_backup_btn' || interaction.customId.startsWith('claim_')) {
      if (data.locked) {
        return interaction.reply({ content: 'claiming is currently closed!', ephemeral: true });
      }
    }

    if (interaction.customId === 'claim_backup_btn') {
      if (data.backups.length >= 5) {
        return interaction.reply({ content: 'backups are full!', ephemeral: true });
      }
      if (data.backups.includes(interaction.user.id)) {
        return interaction.reply({ content: 'you already claimed a backup spot!', ephemeral: true });
      }

      await interaction.reply({ content: 'your claim is processing', ephemeral: true });
      data.backups.push(interaction.user.id);

      await interaction.message.edit({ components: buildBackupRow(data) });

      if (data.backups.length >= 5) {
        const backupMentions = data.backups.map(id => `<@${id}>`).join('\n');
        await interaction.channel.send(`<@${data.hostId}>\n**BACKUP**\n${backupMentions}`);
      }
      return;
    }

    if (!interaction.customId.startsWith('claim_')) return;
    const memberName = interaction.customId.replace('claim_', '');
    if (!(memberName in data.lineup)) return;
    if (Object.values(data.lineup).includes(interaction.user.id)) {
      return interaction.reply({ content: 'you already claimed a member!', ephemeral: true });
    }

    if (data.lineup[memberName] !== null) {
      return interaction.reply({ content: 'this member is already claimed!', ephemeral: true });
    }

    data.lineup[memberName] = interaction.user.id;
    await interaction.reply({ content: 'your claim is processing', ephemeral: true });

    await interaction.message.edit({ components: buildLineupRows(data) });

    const allClaimed = Object.values(data.lineup).every(val => val !== null);
    if (allClaimed) {
      await sendFinalLineup(interaction.channel, data);
    }
  });
}

// Automatically attach to TitanBot's Discord client on login
const { Client: DiscordBaseClient } = await import('discord.js');
const originalLogin = DiscordBaseClient.prototype.login;
DiscordBaseClient.prototype.login = function (...args) {
  if (!this._lineupSystemRegistered) {
    this._lineupSystemRegistered = true;
    registerLineupSystem(this);
  }
  return originalLogin.apply(this, args);
};

export default TitanBot;
