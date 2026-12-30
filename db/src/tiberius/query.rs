use crate::error::DbError;
use ::futures::Stream;
use ::futures::TryStreamExt;
use ::tiberius::QueryItem;
use ::tiberius::Row;
use ::tiberius::error::Error as TiberiusError;

/// Converts the first result set into models as rows arrive, without buffering rows.
///
/// The entire stream is consumed, including later result sets, so the connection
/// is ready for reuse and errors from any result set are propagated.
/// # Arguments
/// * `stream` - The query response stream.
/// # Returns
/// Models in query order, or an empty vector when the first result set is empty.
/// # Errors
/// Returns an error if reading the query response fails.
pub(crate) async fn get_entities<T, S>(stream: S) -> Result<Vec<T>, DbError>
where
    T: for<'a> From<&'a Row>,
    S: Stream<Item = Result<QueryItem, TiberiusError>> + Unpin,
{
    accumulate_rows(stream, Vec::new(), |entities, row| entities.push(T::from(row))).await
}

/// Converts the first row of the first result set into a required model.
///
/// Remaining rows and result sets are consumed without converting them.
/// # Arguments
/// * `stream` - The query response stream.
/// # Returns
/// The model constructed from the first row of the first result set.
/// # Errors
/// Returns an error if reading the response fails, or `DbError::NotFound` if
/// the first result set has no rows, even when later result sets contain rows.
pub(crate) async fn get_entity<T, S>(stream: S) -> Result<T, DbError>
where
    T: for<'a> From<&'a Row>,
    S: Stream<Item = Result<QueryItem, TiberiusError>> + Unpin,
{
    try_get_entity(stream)
        .await?
        .ok_or_else(|| DbError::NotFound("No row returned from query".into()))
}

/// Converts the first row of the first result set into an optional model.
///
/// Remaining rows and result sets are consumed without converting them.
/// # Arguments
/// * `stream` - The query response stream.
/// # Returns
/// The first model, or `None` when the first result set has no rows.
/// # Errors
/// Returns an error if reading any part of the query response fails.
pub(crate) async fn try_get_entity<T, S>(stream: S) -> Result<Option<T>, DbError>
where
    T: for<'a> From<&'a Row>,
    S: Stream<Item = Result<QueryItem, TiberiusError>> + Unpin,
{
    accumulate_rows(stream, None, |entity, row| {
        if entity.is_none() {
            *entity = Some(T::from(row));
        }
    })
    .await
}

/// Accumulates first-result-set rows directly into a value as they arrive.
///
/// Metadata and later result sets are ignored, but the entire response is read
/// before returning. No intermediate row collection is created.
/// # Arguments
/// * `stream` - The query response stream.
/// * `value` - The initial accumulator, such as a vector or a grouping map.
/// * `accumulate` - Updates the accumulator using one first-result-set row.
/// # Returns
/// The accumulated value, unchanged when the first result set is empty.
/// # Errors
/// Returns an error if reading any part of the query response fails.
pub(crate) async fn accumulate_rows<T, S, F>(mut stream: S, mut value: T, mut accumulate: F) -> Result<T, DbError>
where
    S: Stream<Item = Result<QueryItem, TiberiusError>> + Unpin,
    F: FnMut(&mut T, &Row),
{
    while let Some(item) = stream.try_next().await? {
        if let QueryItem::Row(row) = item
            && row.result_index() == 0
        {
            accumulate(&mut value, &row);
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::futures::StreamExt;
    use ::futures::stream;
    use ::std::cell::Cell;
    use ::std::collections::HashMap;
    use ::tiberius::ColumnType;
    use ::tiberius::IntoSql;

    #[derive(Debug, PartialEq)]
    struct Entity {
        id: i32,
        name: String,
    }

    impl From<&Row> for Entity {
        fn from(row: &Row) -> Self {
            Self {
                id: row.get("id").unwrap(),
                name: row.get::<&str, _>("name").unwrap().to_owned(),
            }
        }
    }

    /// Creates a model fixture in the specified result set.
    fn row(id: i32, name: &str, result_index: usize) -> QueryItem {
        QueryItem::Row(
            Row::builder()
                .column("id", ColumnType::Int4, id.into_sql())
                .column("name", ColumnType::NVarchar, name.to_owned().into_sql())
                .result_index(result_index)
                .build(),
        )
    }

    #[tokio::test]
    async fn models_preserve_first_result_order_and_ignore_later_results() {
        let response = stream::iter([Ok(row(2, "second", 0)), Ok(row(1, "first", 0)), Ok(row(3, "later", 1))]);
        let entities: Vec<Entity> = get_entities(response).await.unwrap();
        assert_eq!(
            entities,
            vec![
                Entity {
                    id: 2,
                    name: "second".into()
                },
                Entity {
                    id: 1,
                    name: "first".into()
                },
            ]
        );
    }

    #[tokio::test]
    async fn empty_response_returns_no_models() {
        let entities: Vec<Entity> = get_entities(stream::empty()).await.unwrap();
        assert!(entities.is_empty());
        let entity: Option<Entity> = try_get_entity(stream::empty()).await.unwrap();
        assert!(entity.is_none());
    }

    #[tokio::test]
    async fn empty_first_result_is_not_replaced_by_later_rows() {
        let entities: Vec<Entity> = get_entities(stream::iter([Ok(row(1, "later", 1))])).await.unwrap();
        assert!(entities.is_empty());
        let entity: Option<Entity> = try_get_entity(stream::iter([Ok(row(1, "later", 1))])).await.unwrap();
        assert!(entity.is_none());
        let result = get_entity::<Entity, _>(stream::iter([Ok(row(1, "later", 1))])).await;
        assert!(matches!(result, Err(DbError::NotFound(message)) if message == "No row returned from query"));
    }

    #[tokio::test]
    async fn required_model_reports_not_found_for_an_empty_response() {
        let result = get_entity::<Entity, _>(stream::empty()).await;
        assert!(matches!(result, Err(DbError::NotFound(_))));
    }

    #[tokio::test]
    async fn single_model_helpers_convert_only_the_first_row_and_drain_the_response() {
        let consumed = Cell::new(0);
        let response = stream::iter([
            Ok(row(1, "first", 0)),
            Ok(QueryItem::Row(Row::builder().build())),
            Ok(QueryItem::Row(Row::builder().result_index(1).build())),
        ])
        .inspect(|_| consumed.set(consumed.get() + 1));
        let entity: Entity = get_entity(response).await.unwrap();
        assert_eq!(
            entity,
            Entity {
                id: 1,
                name: "first".into()
            }
        );
        assert_eq!(consumed.get(), 3);
        let entity: Option<Entity> = try_get_entity(stream::iter([Ok(row(1, "first", 0))])).await.unwrap();
        assert_eq!(entity.unwrap().id, 1);
    }

    #[tokio::test]
    async fn errors_after_a_model_or_in_later_results_are_propagated() {
        let response = || {
            stream::iter([
                Ok(row(1, "first", 0)),
                Ok(row(2, "later", 1)),
                Err(::tiberius::error::Error::Protocol("late failure".into())),
            ])
        };
        assert!(matches!(
            get_entities::<Entity, _>(response()).await,
            Err(DbError::Tiberius(_))
        ));
        assert!(matches!(
            get_entity::<Entity, _>(response()).await,
            Err(DbError::Tiberius(_))
        ));
        assert!(matches!(
            try_get_entity::<Entity, _>(response()).await,
            Err(DbError::Tiberius(_))
        ));
    }

    #[tokio::test]
    async fn rows_are_accumulated_before_polling_the_next_item() {
        let accumulated = Cell::new(0);
        let response = stream::iter((0..3).map(|id| {
            assert_eq!(accumulated.get(), id);
            Ok(row(id, "entry", 0))
        }));
        let ids = accumulate_rows(response, Vec::new(), |ids, row| {
            ids.push(row.get::<i32, _>("id").unwrap());
            accumulated.set(accumulated.get() + 1);
        })
        .await
        .unwrap();
        assert_eq!(ids, vec![0, 1, 2]);
    }

    #[tokio::test]
    async fn rows_can_be_grouped_directly_into_models() {
        let response = stream::iter([Ok(row(1, "a", 0)), Ok(row(2, "b", 0)), Ok(row(1, "c", 0))]);
        let groups = accumulate_rows(response, HashMap::<i32, Vec<Entity>>::new(), |groups, row| {
            let entity = Entity::from(row);
            groups.entry(entity.id).or_default().push(entity);
        })
        .await
        .unwrap();
        assert_eq!(
            groups[&1].iter().map(|entity| entity.name.as_str()).collect::<Vec<_>>(),
            vec!["a", "c"]
        );
        assert_eq!(groups[&2][0].name, "b");
    }
}
