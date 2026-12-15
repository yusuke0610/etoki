-- MCP のクライアントに発行した許可を捨てる（ADR 0135、#494）。
--
-- 認可サーバーを外し、認証ありの構成では `/mcp` を開かないことにした。発行
-- した許可・トークン・認可コード・登録したクライアントを読む口はもう無い。
-- 残しておくと、取り消す手段の無い許可が DB に居続ける。
--
-- どれも users か互いを参照する子テーブルで、ほかの表から参照されていない。
-- 落としても users の行には触れない（`-- etoki:rebuild-table` は要らない。
-- ADR 0049）。oauth_grants を参照する oauth_tokens を先に落とす。**戻せない**が、
-- 持っていたのは MCP のクライアントへの許可だけで、使う口が無い。
-- 索引は表と一緒に消える。
--
-- **oauth_states は残す。** 画面のログイン（GitHub）が使う state の表で、
-- 名前が似ているだけで MCP とは関係が無い。
DROP TABLE oauth_tokens;
DROP TABLE oauth_grants;
DROP TABLE oauth_codes;
DROP TABLE oauth_clients;
