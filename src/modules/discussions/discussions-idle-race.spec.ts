import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { DataSource } from 'typeorm';
import { migrations } from '../../migrations';
import { NoticeArchive } from '../notice/notice-archive.entity';
import { DiscussionsService } from './discussions.service';
import {
  DiscussionThread,
  DiscussionThreadStatus,
} from './entities/discussion-thread.entity';
import { DiscussionComment } from './entities/discussion-comment.entity';

const secret = process.env.DISCUSSION_AUTHOR_ID_SECRET;
const idleHours = process.env.DISCUSSION_IDLE_CLOSE_HOURS;

describe('Idle discussion closure rechecks committed eligibility', () => {
  let db: DataSource;
  let service: DiscussionsService;
  beforeEach(async () => {
    process.env.DISCUSSION_AUTHOR_ID_SECRET = 'idle-race-fixture-secret';
    process.env.DISCUSSION_IDLE_CLOSE_HOURS = '24';
    jest.useFakeTimers({ now: new Date('2026-12-03T12:00:00Z') });
    db = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [DiscussionThread, DiscussionComment, NoticeArchive],
      migrations,
    });
    await db.initialize();
    await db.runMigrations({ transaction: 'all' });
    service = new DiscussionsService(
      db.getRepository(DiscussionThread),
      db.getRepository(DiscussionComment),
      db.getRepository(NoticeArchive),
      db,
      undefined,
    );
    await db.query(
      `INSERT INTO discussion_threads
      (id,notice_num,title,status,author_nickname,author_ip_masked,author_id,password_hash,password_salt,comment_count,updated_at)
      VALUES (1,2200001,'Fixture discussion','open','Fixture','127.0.***.***','fixture-author','hash','salt',1,?)`,
      ['2026-11-30 12:00:00'],
    );
    await db.query(`INSERT INTO discussion_comments
      (id,thread_id,notice_num,sequence,message_type,author_nickname,author_ip_masked,author_id,password_hash,password_salt,content)
      VALUES (1,1,2200001,1,'user','Fixture','127.0.***.***','fixture-author','hash','salt','Initial comment')`);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (db?.isInitialized) await db.destroy();
    jest.useRealTimers();
    if (secret === undefined) delete process.env.DISCUSSION_AUTHOR_ID_SECRET;
    else process.env.DISCUSSION_AUTHOR_ID_SECRET = secret;
    if (idleHours === undefined) delete process.env.DISCUSSION_IDLE_CLOSE_HOURS;
    else process.env.DISCUSSION_IDLE_CLOSE_HOURS = idleHours;
  });

  function afterCandidateRead(change: () => Promise<unknown>): void {
    const repository = db.getRepository(DiscussionThread);
    const find = repository.find.bind(repository);
    jest.spyOn(repository, 'find').mockImplementationOnce(async (options) => {
      const selected = await find(options);
      expect(selected.map((thread) => thread.id)).toEqual([1]);
      await change();
      return selected;
    });
  }

  it('keeps a thread open when a new comment commits after candidate selection', async () => {
    afterCandidateRead(() =>
      service.addComment(
        1,
        {
          content: 'Recent comment',
          password: 'fixture-password',
          authorNickname: 'Fixture',
        },
        '127.0.0.1',
      ),
    );
    expect(await service.closeIdleThreads()).toBe(0);
    const detail = await service.getThreadDetail(1);
    expect(detail.thread.status).toBe(DiscussionThreadStatus.OPEN);
    expect(
      detail.comments.map((comment) => [comment.sequence, comment.content]),
    ).toEqual([
      [1, 'Initial comment'],
      [2, 'Recent comment'],
    ]);
  });

  it('does not append another closure after an administrator already closes the candidate', async () => {
    afterCandidateRead(() =>
      service.adminSetThreadStatus(1, DiscussionThreadStatus.CLOSED),
    );
    expect(await service.closeIdleThreads()).toBe(0);
    const detail = await service.getThreadDetail(1);
    expect(detail.thread.status).toBe(DiscussionThreadStatus.CLOSED);
    expect(detail.comments).toHaveLength(2);
    expect(detail.comments[1].content).toBe('관리자에 의해 토론이 닫혔습니다.');
  });

  it('keeps an administrator-reopened thread open after the old idle snapshot was selected', async () => {
    afterCandidateRead(async () => {
      await service.adminSetThreadStatus(1, DiscussionThreadStatus.CLOSED);
      await service.adminSetThreadStatus(1, DiscussionThreadStatus.OPEN);
    });
    expect(await service.closeIdleThreads()).toBe(0);
    const detail = await service.getThreadDetail(1);
    expect(detail.thread.status).toBe(DiscussionThreadStatus.OPEN);
    expect(detail.comments).toHaveLength(3);
    expect(detail.comments[2].content).toBe(
      '관리자에 의해 토론이 다시 열렸습니다.',
    );
  });

  it('still closes a genuinely idle thread once with the next sequence', async () => {
    expect(await service.closeIdleThreads()).toBe(1);
    expect(await service.closeIdleThreads()).toBe(0);
    const detail = await service.getThreadDetail(1);
    expect(detail.thread.status).toBe(DiscussionThreadStatus.CLOSED);
    expect(detail.comments.map((comment) => comment.sequence)).toEqual([1, 2]);
    expect(detail.comments[1].content).toBe(
      '새로운 의견이 24시간 동안 등록되지 않아 토론이 자동으로 종료되었습니다.',
    );
  });
});
