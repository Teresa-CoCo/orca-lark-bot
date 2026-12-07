// Scenarios rendered by `orca plugin check` (each runs on a fresh host with the real worker).
// `autoConnect: false` keeps offline checks deterministic without dialing open.feishu.cn.
import { defineCheck } from 'orca/testing'
import { STORAGE_KEYS } from './store'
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
          conversationKey: 'https://open.feishu.cn|cli_example_app_id|mybot|oc_example_dm|dm:oc_example_dm',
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
          conversationKey: 'https://open.feishu.cn|cli_example_app_id|coder|oc_group_alpha|thread:omt_thread_9',
          senderOpenId: 'ou_example_owner',
          senderName: 'Owner',
          rawText: '@MyBot /Coder 跑一遍单测并汇报结果',
          promptText: '跑一遍单测并汇报结果',
          targetBot: 'Coder',
          status: 'dispatched',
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
  }
  ,
  group_items: {
    // Per-group webhook routing, a discovered group, and an item thread with a pending button press.
    settings: {
      autoConnect: false,
      appId: 'cli_example_app_id',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: 'https://hooks.example.test/mybot',
      allowedChatIds: 'oc_group_alpha\noc_group_beta = https://hooks.example.test/beta-chat'
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_example_owner',
        ownerDmChatId: 'oc_example_dm',
        pairedAt: NOW - 600_000
      },
      [STORAGE_KEYS.chatNames]: [{ chatId: 'oc_group_alpha', name: '发布群', fetchedAt: NOW - 60_000 }],
      [STORAGE_KEYS.discoveredGroups]: [
        {
          chatId: 'oc_group_found',
          name: '试一下',
          firstSeenAt: NOW - 300_000,
          lastSeenAt: NOW - 30_000,
          mentions: 2,
          ownerMentioned: true
        }
      ],
      [STORAGE_KEYS.threads]: [
        {
          conversationKey: 'conv_example_thread',
          tenantAppScope: 'https://open.feishu.cn|cli_example_app_id|mybot',
          chatId: 'oc_group_alpha',
          threadId: 'omt_example_thread',
          anchorMessageId: 'om_example_root',
          targetBot: 'MyBot',
          itemCard: {
            messageId: 'om_example_item_card',
            spec: { title: '修复 flaky 测试', status: 'needs_you', doneMeans: 'CI 连续 3 次通过' },
            updatedAt: NOW - 120_000,
            pendingAction: { action: 'done', at: NOW - 60_000 }
          },
          createdAt: NOW - 3_600_000,
          updatedAt: NOW - 60_000
        }
      ]
    }
  }
})
