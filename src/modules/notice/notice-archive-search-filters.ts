import { Brackets, type SelectQueryBuilder } from 'typeorm';
import { type NoticeArchive } from './notice-archive.entity';
import {
  type ConsultationKind,
  getConsultationToday,
} from '../../utils/consultation-kind';
import { consultationKindSql } from '../../utils/consultation-sql';
import { extractProposerName } from '../../utils/proposer.utils';
import { buildFtsMatchQuery } from '../../utils/fts-query.utils';

export function applyArchiveSearchFilters(
  qb: Pick<SelectQueryBuilder<NoticeArchive>, 'andWhere'>,
  params: {
    search?: string;
    proposer?: string;
    startDate?: Date;
    endDate?: Date;
    consultationStatus?: ConsultationKind;
  },
): void {
  if (params.consultationStatus) {
    qb.andWhere(`${consultationKindSql()} = :consultationStatus`, {
      consultationStatus: params.consultationStatus,
      consultationToday: getConsultationToday(),
    });
  }
  const search = (params.search || '').trim();
  const proposer = (params.proposer || '').trim();

  if (params.startDate && params.endDate) {
    const rangeStart =
      params.startDate <= params.endDate ? params.startDate : params.endDate;
    const rangeEnd =
      params.startDate <= params.endDate ? params.endDate : params.startDate;
    qb.andWhere(
      'archive.archive_started_at BETWEEN :rangeStart AND :rangeEnd',
      {
        rangeStart,
        rangeEnd,
      },
    );
  } else if (params.startDate) {
    qb.andWhere('archive.archive_started_at >= :startDate', {
      startDate: params.startDate,
    });
  } else if (params.endDate) {
    qb.andWhere('archive.archive_started_at <= :endDate', {
      endDate: params.endDate,
    });
  }

  if (proposer) {
    const extractedNames = extractProposerName(proposer);
    const namesToSearch =
      extractedNames.length > 0 ? extractedNames : [proposer];
    qb.andWhere(
      new Brackets((query) => {
        for (let i = 0; i < namesToSearch.length; i++) {
          const paramName = `proposerSearch_${i}`;
          const pattern = `%${namesToSearch[i]}%`;
          if (i === 0) {
            query.where(
              '(archive.contentProposer LIKE :' +
                paramName +
                ' OR archive.subject LIKE :' +
                paramName +
                ')',
              { [paramName]: pattern },
            );
          } else {
            query.orWhere(
              '(archive.contentProposer LIKE :' +
                paramName +
                ' OR archive.subject LIKE :' +
                paramName +
                ')',
              { [paramName]: pattern },
            );
          }
        }
      }),
    );
  }

  if (!search) {
    return;
  }

  // proposalReason is always part of a keyword search now. Its
  // body text is far too large for a LIKE scan, so it is matched through the
  // FTS5 index (see the FTS migration); `subject`/`committee`/
  // `contentProposer` keep their LIKE predicates because FTS tokenizes on
  // word boundaries and Korean bill names are single tokens (searching
  // "보호" must still find "상가건물 임대차보호법"). The LIKE fallback only
  // applies when the query has no indexable term at all.
  const ftsQuery = buildFtsMatchQuery(search);

  qb.andWhere(
    new Brackets((query) => {
      query
        .where('archive.subject LIKE :search', {
          search: `%${search}%`,
        })
        .orWhere('archive.committee LIKE :search', {
          search: `%${search}%`,
        })
        .orWhere('archive.contentProposer LIKE :search', {
          search: `%${search}%`,
        });

      if (ftsQuery) {
        query.orWhere(
          'archive.rowid IN (SELECT rowid FROM notice_archives_fts WHERE notice_archives_fts MATCH :ftsQuery)',
          { ftsQuery },
        );
      } else {
        query.orWhere('archive.proposalReason LIKE :search', {
          search: `%${search}%`,
        });
      }
    }),
  );
}
