// Scenarios rendered by `orca plugin check` & `orca plugin shot` (each runs on a fresh host with the real worker).
// `autoConnect: false` keeps offline checks deterministic without dialing open.feishu.cn.
import { defineCheck } from 'orca/testing'
import { botAppSecretKey, botDefaultWebhookKey, botRouteWebhookKey } from './migration'
import { STORAGE_KEYS } from './store'
import { DEFAULT_FEISHU_BOT_ID } from './types'
import { SECRET_APP_SECRET } from './worker'

const NOW = Date.now()

export default defineCheck({
  unconfigured: {
    settings: {
      autoConnect: false,
      appId: '',
      targetBot: 'MyBot',
      webhookUrl: ''
    }
  },
  oneclick_awaiting_first_dm: {
    // After one-click creation: credentials saved, creator only expected as Owner, MCP tool seen.
    settings: {
      autoConnect: false,
      appId: 'cli_example_created_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: ''
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        expectedOwnerOpenId: 'ou_example_creator',
        expectedOwnerAppId: 'cli_example_created_app',
        expectedOwnerSetAt: NOW - 120_000,
        expectedOwnerMismatchAt: NOW - 30_000
      },
      [STORAGE_KEYS.setup]: { mcpLastSeenAt: NOW - 60_000 }
    }
  },
  paired_idle: {
    settings: {
      autoConnect: false,
      appId: 'cli_example_app_id',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: '',
      allowedChatIds: 'oc_group_alpha'
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_example_owner',
        ownerDmChatId: 'oc_example_dm',
        pairedAt: NOW - 600_000
      }
    }
  },
  active_requests: {
    persisted: { plugin: { activeTab: 'activity' } },
    settings: {
      autoConnect: false,
      appId: 'cli_example_app_id',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: '',
      botRoutes: 'Coder=https://hooks.example.test/coder',
      allowedChatIds: 'oc_group_alpha'
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_example_owner',
        ownerDmChatId: 'oc_example_dm',
        pairedAt: NOW - 3_600_000,
        pendingCode: {
          code: '482913',
          createdAt: NOW - 60_000,
          expiresAt: NOW + 540_000,
          attempts: 0,
          maxAttempts: 5
        }
      },
      [STORAGE_KEYS.dedupe]: [
        { messageId: 'om_msg_1', seenAt: NOW - 120_000 },
        { messageId: 'om_msg_2', seenAt: NOW - 60_000 }
      ],
      [STORAGE_KEYS.requests]: [
        {
          requestId: 'req_demo_1',
          messageId: 'om_msg_1',
          chatId: 'oc_example_dm',
          chatType: 'p2p',
          conversationKey: 'conv_demo_dm_1',
          senderOpenId: 'ou_example_owner',
          senderName: 'Owner',
          rawText: '帮我看下今天的 PR 进展',
          promptText: '帮我看下今天的 PR 进展',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          progressHistory: [],
          finalAnswer: '已完成检查：当前有 2 个 PR 待合并。',
          createdAt: NOW - 120_000,
          updatedAt: NOW - 95_000,
          deadlineAt: NOW + 180_000
        },
        {
          requestId: 'req_demo_2',
          messageId: 'om_msg_2',
          chatId: 'oc_group_alpha',
          chatType: 'group',
          threadId: 'omt_thread_9',
          conversationKey: 'conv_demo_grp_2',
          senderOpenId: 'ou_example_owner',
          senderName: 'Owner',
          rawText: '@MyBot /Coder 跑一遍单测并汇报结果',
          promptText: '跑一遍单测并汇报结果',
          targetBot: 'Coder',
          status: 'dispatched',
          sessionReused: true,
          progressHistory: [{ at: NOW - 45_000, stage: 'Testing', text: '正在执行单元测试…' }],
          createdAt: NOW - 60_000,
          updatedAt: NOW - 45_000,
          deadlineAt: NOW + 240_000
        },
        {
          requestId: 'ntf_demo_1',
          kind: 'notify',
          messageId: 'om_msg_1',
          chatId: 'oc_example_dm',
          chatType: 'p2p',
          conversationKey: 'conv_0f4c2a9e8b7d6c5a4f3e2d1c0b9a8f7e',
          senderOpenId: '',
          senderName: 'MyBot',
          rawText: '夜间回归已跑完：412 通过，0 失败。',
          promptText: '夜间回归已跑完：412 通过，0 失败。',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          progressHistory: [],
          createdAt: NOW - 30_000,
          updatedAt: NOW - 30_000,
          postedAt: NOW - 30_000,
          deadlineAt: NOW - 30_000
        }
      ]
    }
  },
  multi_bot_overview: {
    persisted: { plugin: { activeTab: 'overview' } },
    settings: { autoConnect: false },
    secrets: {
      [botAppSecretKey(DEFAULT_FEISHU_BOT_ID)]: 'example_secret_tim',
      [botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID)]: 'https://hooks.example.test/tim',
      [botRouteWebhookKey(DEFAULT_FEISHU_BOT_ID, 'rt_coder')]: 'https://hooks.example.test/coder',
      [botAppSecretKey('fb_susan01')]: 'example_secret_susan',
      [botDefaultWebhookKey('fb_susan01')]: 'https://hooks.example.test/susan'
    },
    storage: {
      [STORAGE_KEYS.setup]: { mcpLastSeenAt: NOW - 30_000 },
      [STORAGE_KEYS.botsV2]: {
        version: 2,
        sharedOwner: { ownerUnionId: 'on_example_union', pairedAt: NOW - 3_600_000, sourceBotId: DEFAULT_FEISHU_BOT_ID },
        global: { sessionReuseEnabled: true },
        bots: [
          {
            id: DEFAULT_FEISHU_BOT_ID,
            name: '主飞书助手',
            enabled: true,
            appId: 'cli_example_tim',
            domain: 'https://open.feishu.cn',
            defaultTargetBot: 'Tim',
            defaultWebhookPreview: 'https://hooks.example.test/…',
            extraRoutes: [{ id: 'rt_coder', name: 'Coder', webhookPreview: 'https://hooks.example.test/…' }],
            exemptGroups: [{ chatId: 'oc_ops_team', name: '运维值班群', allowNonOwner: false, addedAt: NOW - 600_000 }],
            allowGroupPrefixWithoutMention: false,
            groupReplyMode: 'in-place',
            ownerMode: 'isolated',
            ownerPairing: { ownerOpenId: 'ou_example_owner', ownerUnionId: 'on_example_union', pairedAt: NOW - 3_600_000 },
            createdAt: NOW - 3_600_000,
            updatedAt: NOW - 60_000
          },
          {
            id: 'fb_susan01',
            name: 'Susan 情报助手',
            enabled: true,
            appId: 'cli_example_susan',
            domain: 'https://open.feishu.cn',
            defaultTargetBot: 'Susan',
            defaultWebhookPreview: 'https://hooks.example.test/…',
            extraRoutes: [],
            exemptGroups: [{ chatId: 'oc_info_grp', name: '资料整理群', allowNonOwner: true, addedAt: NOW - 300_000 }],
            allowGroupPrefixWithoutMention: false,
            groupReplyMode: 'in-place',
            ownerMode: 'shared',
            ownerPairing: { ownerOpenId: 'ou_example_owner_b', ownerUnionId: 'on_example_union', pairedAt: NOW - 1_800_000 },
            createdAt: NOW - 1_800_000,
            updatedAt: NOW - 60_000
          }
        ]
      }
    }
  },
  exempt_groups_fetched: {
    persisted: { plugin: { activeTab: 'groups' } },
    settings: { autoConnect: false },
    secrets: {
      [botAppSecretKey(DEFAULT_FEISHU_BOT_ID)]: 'example_secret_tim',
      [botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID)]: 'https://hooks.example.test/tim'
    },
    storage: {
      [STORAGE_KEYS.botsV2]: {
        version: 2,
        global: { sessionReuseEnabled: true },
        bots: [
          {
            id: DEFAULT_FEISHU_BOT_ID,
            name: '主飞书助手',
            enabled: true,
            appId: 'cli_example_tim',
            domain: 'https://open.feishu.cn',
            defaultTargetBot: 'Tim',
            defaultWebhookPreview: 'https://hooks.example.test/…',
            extraRoutes: [],
            exemptGroups: [
              { chatId: 'oc_ops_team', name: '运维值班群', allowNonOwner: false, addedAt: NOW - 600_000 },
              { chatId: 'oc_dev_chat', name: '研发协作小群', allowNonOwner: true, addedAt: NOW - 300_000 }
            ],
            allowGroupPrefixWithoutMention: false,
            allowGroupThreadWithoutMention: true,
            groupReplyMode: 'in-place',
            ownerMode: 'isolated',
            ownerPairing: { ownerOpenId: 'ou_example_owner', pairedAt: NOW - 3_600_000 },
            createdAt: NOW - 3_600_000,
            updatedAt: NOW - 60_000
          }
        ]
      }
    }
  },
  exempt_groups_permission_fallback: {
    persisted: { plugin: { activeTab: 'groups' } },
    settings: { autoConnect: false },
    secrets: {
      [botAppSecretKey(DEFAULT_FEISHU_BOT_ID)]: 'example_secret_tim'
    },
    storage: {
      [STORAGE_KEYS.botsV2]: {
        version: 2,
        global: { sessionReuseEnabled: true },
        bots: [
          {
            id: DEFAULT_FEISHU_BOT_ID,
            name: '主飞书助手',
            enabled: true,
            appId: 'cli_example_tim',
            domain: 'https://open.feishu.cn',
            defaultTargetBot: 'Tim',
            extraRoutes: [],
            exemptGroups: [],
            allowGroupPrefixWithoutMention: false,
            allowGroupThreadWithoutMention: false,
            groupReplyMode: 'in-place',
            ownerMode: 'isolated',
            ownerPairing: { ownerOpenId: 'ou_example_owner', pairedAt: NOW - 3_600_000 },
            createdAt: NOW - 3_600_000,
            updatedAt: NOW - 60_000
          }
        ]
      }
    }
  },
  reused_thread_activity: {
    persisted: { plugin: { activeTab: 'activity' } },
    settings: { autoConnect: false },
    secrets: {
      [botAppSecretKey(DEFAULT_FEISHU_BOT_ID)]: 'example_secret_tim',
      [botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID)]: 'https://hooks.example.test/tim',
      [botAppSecretKey('fb_susan01')]: 'example_secret_susan',
      [botDefaultWebhookKey('fb_susan01')]: 'https://hooks.example.test/susan'
    },
    storage: {
      [STORAGE_KEYS.botsV2]: {
        version: 2,
        global: { sessionReuseEnabled: true },
        bots: [
          {
            id: DEFAULT_FEISHU_BOT_ID,
            name: '主飞书助手',
            enabled: true,
            appId: 'cli_example_tim',
            domain: 'https://open.feishu.cn',
            defaultTargetBot: 'Tim',
            defaultWebhookPreview: 'https://hooks.example.test/…',
            extraRoutes: [],
            exemptGroups: [{ chatId: 'oc_ops_team', name: '运维值班群', allowNonOwner: true, addedAt: NOW - 600_000 }],
            allowGroupPrefixWithoutMention: false,
            groupReplyMode: 'in-place',
            ownerMode: 'isolated',
            ownerPairing: { ownerOpenId: 'ou_example_owner', pairedAt: NOW - 3_600_000 },
            createdAt: NOW - 3_600_000,
            updatedAt: NOW - 60_000
          },
          {
            id: 'fb_susan01',
            name: 'Susan 助手',
            enabled: true,
            appId: 'cli_example_susan',
            domain: 'https://open.feishu.cn',
            defaultTargetBot: 'Susan',
            defaultWebhookPreview: 'https://hooks.example.test/…',
            extraRoutes: [],
            exemptGroups: [],
            allowGroupPrefixWithoutMention: false,
            allowGroupThreadWithoutMention: false,
            groupReplyMode: 'in-place',
            ownerMode: 'shared',
            ownerPairing: { ownerOpenId: 'ou_example_owner_b', pairedAt: NOW - 1_800_000 },
            createdAt: NOW - 1_800_000,
            updatedAt: NOW - 60_000
          }
        ]
      },
      [STORAGE_KEYS.requests]: [
        {
          requestId: 'req_thread_reuse_2',
          feishuBotId: DEFAULT_FEISHU_BOT_ID,
          messageId: 'om_t2',
          chatId: 'oc_ops_team',
          chatType: 'group',
          threadId: 'omt_ops_1',
          conversationKey: 'conv_ops_thread_1',
          senderOpenId: 'ou_example_member',
          senderName: 'Group Member',
          senderRole: 'member',
          rawText: '@Tim 顺便帮我看下日志',
          promptText: '顺便帮我看下日志',
          targetBot: 'Tim',
          status: 'posted',
          outcome: 'completed',
          sessionReused: true,
          orcaChatId: 'bb415c81-46a8-4dc5-9e35-88dd66eafb8f',
          progressHistory: [],
          finalAnswer: '已在原会话中核对完最新 50 行日志，无异常报错。',
          createdAt: NOW - 20_000,
          updatedAt: NOW - 10_000,
          deadlineAt: NOW + 180_000
        },
        {
          requestId: 'req_susan_1',
          feishuBotId: 'fb_susan01',
          messageId: 'om_s1',
          chatId: 'oc_susan_dm',
          chatType: 'p2p',
          conversationKey: 'conv_susan_dm_1',
          senderOpenId: 'ou_example_owner_b',
          senderName: 'Owner',
          senderRole: 'owner',
          rawText: '整理今天的公告摘要',
          promptText: '整理今天的公告摘要',
          targetBot: 'Susan',
          status: 'dispatched',
          progressHistory: [],
          createdAt: NOW - 45_000,
          updatedAt: NOW - 40_000,
          deadlineAt: NOW + 200_000
        }
      ]
    }
  }
})
