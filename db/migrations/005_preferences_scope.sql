ALTER TABLE notification_preferences
    DROP CONSTRAINT notification_preferences_factory_id_user_id_fkey,
    ADD FOREIGN KEY (factory_id) REFERENCES factories(id),
    ADD FOREIGN KEY (user_id) REFERENCES users(id);

CREATE INDEX notification_preferences_user ON notification_preferences(user_id);
