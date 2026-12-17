import './src/app.js'; // === CUSTOM MULTI-HOST LINEUP & BACKUP SYSTEM ===
const { 
  EmbedBuilder: LineupEmbed, 
  ActionRowBuilder: LineupRow, 
  ButtonBuilder: LineupBtn, 
  ButtonStyle: LineupStyle 
} = require('discord.js');

// 1. Paste your Host Role ID and Trial Host Role ID inside the quotes below
const HOST_ROLE_IDS = [
  '<@&1582888858671128698>',
  '<@&1582901774489227458>'
];

// Stores separate lineups, backups, lock status, and message IDs for each thread/channel
const activeHostings = new Map();

function getHostingData(channelId) {
  if (!activeHostings.has(channelId)) {
    activeHostings.set(channelId, {
      hostId: null,
      locked: true, // Starts closed/locked by default
      lineupMessageId: null,
      backupMessageId: null,
      lineup: { daniela: null, lara: null, megan: null, sophia: null, yoonchae: null },
      backups: []
    });
  }
  return activeHostings.get(channelId);
}

// Helper to build the member buttons based on current claims & lock status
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

  return [row1, row2];
}

// Helper to build the backup button based on current count & lock status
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

// Helper to lock or unlock the thread & update buttons
async function setThreadLockState(channel, data, shouldLock) {
  data.locked = shouldLock;

  // Lock/unlock the Discord thread if it is a thread/forum post
  if (channel.isThread()) {
    try {
      await channel.setLocked(shouldLock);
    } catch (err) {
      console.error('Could not lock/unlock thread (check Manage Threads permission):', err);
    }
  }

  // Refresh the buttons on both panels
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

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  const lineupCommands = ['!startlineup', '!startbackup', '!postlineup', '!open', '!close'];
  if (!lineupCommands.includes(message.content)) return;

  // Restrict commands to Host role, Trial Host role, or Administrators
  const isHost = HOST_ROLE_IDS.some(id => message.member.roles.cache.has(id)) || message.member.permissions.has('Administrator');
  if (!isHost) {
    return message.reply('Only hosts can use this command!');
  }

  const data = getHostingData(message.channel.id);

  // --- OPEN CLAIMING & THREAD (!open) ---
  if (message.content === '!open') {
    await setThreadLockState(message.channel, data, false);
    const reply = await message.channel.send('🔓 **Claiming is now OPEN!** Pick your roles below.');
    setTimeout(() => reply.delete().catch(() => {}), 4000); // Auto-deletes notice after 4s
    return;
  }

  // --- CLOSE CLAIMING & THREAD (!close) ---
  if (message.content === '!close') {
    await setThreadLockState(message.channel, data, true);
    const reply = await message.channel.send('🔒 **Claiming is now CLOSED.**');
    setTimeout(() => reply.delete().catch(() => {}), 4000); // Auto-deletes notice after 4s
    return;
  }

  // --- START MEMBER CLAIMING CLOSED (!startlineup) ---
  if (message.content === '!startlineup') {
    data.hostId = message.author.id;
    data.locked = true; // Starts closed
    data.lineup = { daniela: null, lara: null, megan: null, sophia: null, yoonchae: null };

    const embed = new LineupEmbed()
      .setTitle('CLAIM YOUR ROLE BELOW')
      .setDescription('click a button below to claim a member! each button can only be clicked once, so choose wisely')
      .setImage('https://files.catbox.moe/bebwz0.jpeg')
      .setFooter({ text: 'if you see "interaction failed," it means the bot has received its maximum amount of clicks for your preferred member and is processing it.' })
      .setColor('#2b2d31');

    const sentMsg = await message.channel.send({ embeds: [embed], components: buildLineupRows(data) });
    data.lineupMessageId = sentMsg.id;

    // Lock the thread so nobody can message or react while closed
    await setThreadLockState(message.channel, data, true);
  }

  // --- START BACKUP CLAIMING CLOSED (!startbackup) ---
  if (message.content === '!startbackup') {
    if (!data.hostId) data.hostId = message.author.id;
    data.locked = true; // Starts closed
    data.backups = [];

    const embed = new LineupEmbed()
      .setTitle('CLAIM BACKUPS HERE')
      .setDescription('didn\'t get a role in the member claiming? try for a backup spot!')
      .setImage('https://files.catbox.moe/aa8l01.jpeg
')
      .setFooter({ text: 'if you see "interaction failed," it means the bot has received its maximum amount of clicks for your preferred member and is processing it.' })
      .setColor('#2b2d31');

    const sentMsg = await message.channel.send({ embeds: [embed], components: buildBackupRow(data) });
    data.backupMessageId = sentMsg.id;

    // Lock the thread so nobody can message or react while closed
    await setThreadLockState(message.channel, data, true);
  }

  // --- FORCE POST EARLY (!postlineup) ---
  if (message.content === '!postlineup') {
    await sendFinalLineup(message.channel, data);
  }
});

// Block emoji reactions while a hosting thread is closed
client.on('messageReactionAdd', async (reaction, user) => {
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

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isButton()) return;
  const data = getHostingData(interaction.channel.id);

  // Block clicks if claiming is closed
  if (interaction.customId === 'claim_backup_btn' || interaction.customId.startsWith('claim_')) {
    if (data.locked) {
      return interaction.reply({ content: 'claiming is currently closed!', ephemeral: true });
    }
  }

  // --- HANDLE BACKUP BUTTON ---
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

  // --- HANDLE MEMBER BUTTONS ---
  if (!interaction.customId.startsWith('claim_')) return;
  const memberName = interaction.customId.replace('claim_', '');
  if (!(memberName in data.lineup)) return;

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

async function sendFinalLineup(channel, data) {
  const formatUser = (id) => id ? `<@${id}>` : '*unclaimed*';

  // You can replace the emojis below with your custom <:name:id> Discord emojis
  const finalMessage = 
`<@${data.hostId}>
**LINE UP**
<:daniela:1486650430766448781>daniela: ${formatUser(data.lineup.daniela)}
<:lara:1486650462760341546>lara: ${formatUser(data.lineup.lara)}
<:megan:1486650531131818097>megan: ${formatUser(data.lineup.megan)}
<:SophiaDreamAnchor:1577857511690870934>sophia: ${formatUser(data.lineup.sophia)}
<:yoonchae:1486650602368008313>yoonchae: ${formatUser(data.lineup.yoonchae)}`;

  await channel.send(finalMessage);
}
