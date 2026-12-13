-- 画面のテスト用の家族と、きのうまでの記録。家事は migrations の初期データを使う
INSERT INTO members (id, name, sort, color) VALUES (1, 'はなこ', 1, 1), (2, 'たろう', 2, 2);

-- 集計の棒や割合が描かれるよう、きのうとおとといの 2 日ぶんを入れる(+5 時間 = JST 4:00 区切りの日付)
INSERT INTO history (date, task_id, title, kind, sort, created_at, done_at)
  SELECT date('now', '+5 hours', d.back), t.id, t.title, t.kind, t.sort, 0,
    CASE WHEN t.title = '掃除機' THEN NULL ELSE unixepoch('now', d.back) * 1000 END
  FROM tasks t, (SELECT '-1 day' AS back UNION ALL SELECT '-2 days') d;
INSERT INTO history_doers (history_id, member_id, name)
  SELECT id, 1, 'はなこ' FROM history WHERE done_at IS NOT NULL;
