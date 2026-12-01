"""add view_snapshots table, snapshot layer rows, and views.state_version

Revision ID: d4e8b1a7c365
Revises: a7d3e9f1c204
Create Date: 2026-12-01 00:00:00.000000

"""
import secrets

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = 'd4e8b1a7c365'
down_revision = 'a7d3e9f1c204'
branch_labels = None
depends_on = None

# Mirrors fileglancer.database.VIEW_KEY_LENGTH (frozen at migration time).
VIEW_KEY_LENGTH = 12

views = sa.table(
    'views',
    sa.column('id', sa.Integer),
    sa.column('ng_state', sa.JSON),
    sa.column('updated_at', sa.DateTime),
)
view_snapshots = sa.table(
    'view_snapshots',
    sa.column('id', sa.Integer),
    sa.column('view_id', sa.Integer),
    sa.column('key', sa.String),
    sa.column('name', sa.String),
    sa.column('ng_state', sa.JSON),
    sa.column('created_at', sa.DateTime),
)

_LAYER_COPY_COLS = (
    'view_id', 'data_link_id', 'layer_index', 'channel', 'opts',
    'fsp_name', 'path', 'sharing_key', 'url_prefix', 'broken',
)


def upgrade() -> None:
    op.create_table(
        'view_snapshots',
        sa.Column('id', sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column('view_id', sa.Integer(), sa.ForeignKey('views.id'), nullable=False),
        sa.Column('key', sa.String(), nullable=False),
        sa.Column('name', sa.String(), nullable=False),
        sa.Column('ng_state', sa.JSON(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
    )
    op.create_index('ix_view_snapshots_view_id', 'view_snapshots', ['view_id'])
    op.create_index('ix_view_snapshots_key', 'view_snapshots', ['key'], unique=True)

    with op.batch_alter_table('view_layers') as batch:
        batch.add_column(sa.Column('snapshot_id', sa.Integer(), nullable=True))
        batch.create_foreign_key('fk_view_layers_snapshot_id', 'view_snapshots', ['snapshot_id'], ['id'])
        batch.create_index('ix_view_layers_snapshot_id', ['snapshot_id'])
    with op.batch_alter_table('views') as batch:
        batch.add_column(sa.Column('state_version', sa.Integer(), nullable=False, server_default='0'))

    # One snapshot per existing View, so the live state is never the only copy.
    conn = op.get_bind()
    cols = ', '.join(_LAYER_COPY_COLS)
    for view in conn.execute(sa.select(views.c.id, views.c.ng_state, views.c.updated_at)).fetchall():
        snapshot_id = conn.execute(
            view_snapshots.insert().values(
                view_id=view.id,
                key=secrets.token_urlsafe(VIEW_KEY_LENGTH),
                name=f"Saved {view.updated_at:%Y-%m-%d}",
                ng_state=view.ng_state,
                created_at=view.updated_at,
            ).returning(view_snapshots.c.id)
        ).scalar_one()
        conn.execute(
            sa.text(
                f"INSERT INTO view_layers ({cols}, snapshot_id) "
                f"SELECT {cols}, :sid FROM view_layers "
                "WHERE view_id = :vid AND snapshot_id IS NULL"
            ),
            {'sid': snapshot_id, 'vid': view.id},
        )


def downgrade() -> None:
    op.execute('DELETE FROM view_layers WHERE snapshot_id IS NOT NULL')
    with op.batch_alter_table('views') as batch:
        batch.drop_column('state_version')
    with op.batch_alter_table('view_layers') as batch:
        batch.drop_index('ix_view_layers_snapshot_id')
        batch.drop_constraint('fk_view_layers_snapshot_id', type_='foreignkey')
        batch.drop_column('snapshot_id')
    op.drop_index('ix_view_snapshots_key', table_name='view_snapshots')
    op.drop_index('ix_view_snapshots_view_id', table_name='view_snapshots')
    op.drop_table('view_snapshots')
